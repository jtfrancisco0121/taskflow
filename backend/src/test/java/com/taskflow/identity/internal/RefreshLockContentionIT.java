package com.taskflow.identity.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.taskflow.IntegrationTest;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;

/**
 * ClickUp 14yq6g334r6 item 1: a dead token never queues on its family lock, and a request that
 * waits too long for a busy family gives up with 503 instead of holding a pool connection.
 */
@DisplayName("AUTH-2 refresh family lock contention")
class RefreshLockContentionIT extends IntegrationTest {

  @Autowired private DataSource dataSource;

  private ExecutorService pool;

  @BeforeEach
  void startPool() {
    pool = Executors.newSingleThreadExecutor();
  }

  @AfterEach
  void stopPool() {
    pool.shutdownNow();
  }

  private Resp signup() {
    return post(
        "/api/v1/auth/signup",
        null,
        Map.of("email", AuthIT.email(), "password", AuthIT.PASSWORD, "displayName", "Contention"));
  }

  private Resp refresh(String cookie) {
    return post("/api/v1/auth/refresh", null, null, "Cookie", cookie);
  }

  private Resp signOut(String cookie) {
    return post("/api/v1/auth/signout", null, null, "Cookie", cookie);
  }

  private static String hashOf(String cookie) {
    return AuthService.sha256(cookie.substring("refresh_token=".length()));
  }

  private UUID familyOf(String cookie) {
    return jdbc.queryForObject(
        "SELECT family_id FROM refresh_token WHERE token_hash = ?", UUID.class, hashOf(cookie));
  }

  /** Takes the family's advisory lock on its own connection, as a concurrent request would. */
  private Connection holdFamilyLock(UUID family) throws Exception {
    Connection c = dataSource.getConnection();
    c.setAutoCommit(false);
    try (PreparedStatement s =
        c.prepareStatement("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))")) {
      s.setString(1, AuthService.familyLockKey(family));
      s.execute();
    }
    return c;
  }

  private static void release(Connection c) throws Exception {
    c.rollback();
    c.close();
  }

  /** Requests other than the holder waiting on this family's advisory lock. */
  private int waitersOn(UUID family, int holderPid) {
    return jdbc.queryForObject(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND NOT granted"
            + " AND pid <> ? AND ((classid::bigint << 32) | objid::bigint) ="
            + " hashtextextended(?, 0)",
        Integer.class,
        holderPid,
        AuthService.familyLockKey(family));
  }

  private int liveTokensIn(UUID family) {
    return jdbc.queryForObject(
        "SELECT count(*) FROM refresh_token WHERE family_id = ? AND revoked_at IS NULL",
        Integer.class,
        family);
  }

  private static int pidOf(Connection c) throws Exception {
    try (var rs = c.createStatement().executeQuery("SELECT pg_backend_pid()")) {
      rs.next();
      return rs.getInt(1);
    }
  }

  /** Polls pg_locks while the request runs; the most waiters seen on the family. */
  private int maxWaitersWhile(Future<Resp> request, UUID family, int holderPid) throws Exception {
    int max = 0;
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1);
    while (!request.isDone() && System.nanoTime() < deadline) {
      max = Math.max(max, waitersOn(family, holderPid));
      Thread.sleep(20);
    }
    return max;
  }

  /** Blocks until a request other than the holder waits on the family's lock (at most 10 s). */
  private void awaitWaiterOn(UUID family, int holderPid) throws Exception {
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
    while (waitersOn(family, holderPid) == 0) {
      assertThat(System.nanoTime()).as("a waiter on the family lock").isLessThan(deadline);
      Thread.sleep(20);
    }
  }

  @Test
  void aRevokedTokenIsRefusedWithoutWaitingOnItsFamilyLock() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    assertThat(signOut(a).status()).isEqualTo(204);
    UUID family = familyOf(a);

    Connection holder = holdFamilyLock(family);
    try {
      Future<Resp> request = pool.submit(() -> refresh(a));
      int waiters = maxWaitersWhile(request, family, pidOf(holder));

      assertThat(waiters).isZero();
      assertThat(request.get(5, TimeUnit.SECONDS).status()).isEqualTo(401);
    } finally {
      release(holder);
    }
  }

  @Test
  void anExpiredUnrotatedTokenIsRefusedWithoutWaitingOnItsFamilyLock() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    jdbc.update(
        "UPDATE refresh_token SET expires_at = now() - interval '1 second' WHERE token_hash = ?",
        hashOf(a));
    UUID family = familyOf(a);

    Connection holder = holdFamilyLock(family);
    try {
      Future<Resp> request = pool.submit(() -> refresh(a));
      int waiters = maxWaitersWhile(request, family, pidOf(holder));

      assertThat(waiters).isZero();
      assertThat(request.get(5, TimeUnit.SECONDS).status()).isEqualTo(401);
    } finally {
      release(holder);
    }
  }

  @Test
  void aRefreshThatWaitsTooLongForItsFamilyGets503AndRotatesNothing() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    UUID family = familyOf(a);

    Connection holder = holdFamilyLock(family);
    Resp answer;
    try {
      answer = pool.submit(() -> refresh(a)).get(15, TimeUnit.SECONDS);
    } finally {
      release(holder);
    }

    assertThat(answer.status()).isEqualTo(503);
    assertThat(answer.headers().getFirst("Retry-After")).isEqualTo("1");
    assertThat(answer.text("/code")).isEqualTo("request.busy");
    assertThat(
            jdbc.queryForObject(
                "SELECT count(*) FROM refresh_token WHERE family_id = ? AND rotated_at IS NULL"
                    + " AND revoked_at IS NULL",
                Integer.class,
                family))
        .isEqualTo(1);
    // The family is free again: the same token still rotates.
    assertThat(refresh(a).status()).isEqualTo(200);
  }

  /** A response and whether the test's holder still had the family lock when it arrived. */
  private record Answered(Resp resp, boolean whileLockHeld) {}

  private int pendingRevocationsOf(UUID family) {
    return jdbc.queryForObject(
        "SELECT count(*) FROM refresh_pending_revocation WHERE family_id = ?",
        Integer.class,
        family);
  }

  /**
   * Slice 2 of 14yq6g334r6: a sign-out that cannot get its family lock still answers 204 after one
   * locked attempt; the pending-revocation row it wrote first makes the next refresh of any token
   * in the family revoke the family and answer 401.
   */
  @Test
  void aSignOutAgainstABusyFamilyAnswers204AndTheNextRefreshRevokesTheFamily() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    Resp rotated = refresh(a);
    assertThat(rotated.status()).isEqualTo(200);
    String b = AuthIT.refreshCookie(rotated);
    UUID family = familyOf(a);

    Connection holder = holdFamilyLock(family);
    AtomicBoolean lockHeld = new AtomicBoolean(true);
    Future<Answered> request =
        pool.submit(() -> {
          Resp r = signOut(b);
          return new Answered(r, lockHeld.get());
        });
    try {
      // The holder lets go only once the sign-out has answered, or after a bound far above its one
      // 2 s lock wait. A sign-out that queues on the family lock until it is free answers only
      // after this release, so the ordering, not the wall clock, is what the test checks.
      request.get(15, TimeUnit.SECONDS);
    } catch (TimeoutException stillWaiting) {
      // Asserted below, after the release lets the sign-out finish.
    } finally {
      lockHeld.set(false);
      release(holder);
    }
    Answered answered = request.get(30, TimeUnit.SECONDS);
    Resp answer = answered.resp();

    assertThat(answered.whileLockHeld())
        .as("sign-out answered while the family lock was still held")
        .isTrue();
    assertThat(answer.status()).isEqualTo(204);
    assertThat(answer.headers().getFirst("Set-Cookie")).contains("Max-Age=0");
    assertThat(pendingRevocationsOf(family)).isEqualTo(1);
    assertThat(liveTokensIn(family)).isEqualTo(2);

    // The old (rotated, within the grace) token and its successor are both refused.
    assertThat(refresh(a).status()).isEqualTo(401);
    assertThat(refresh(b).status()).isEqualTo(401);
    assertThat(liveTokensIn(family)).isZero();
    // Cleanup: the row goes once the family is revoked.
    assertThat(pendingRevocationsOf(family)).isZero();
  }

  @Test
  void aSignOutThatGetsItsFamilyLockRevokesAtOnceAndLeavesNoPendingRow() {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    UUID family = familyOf(a);

    assertThat(signOut(a).status()).isEqualTo(204);

    assertThat(liveTokensIn(family)).isZero();
    assertThat(pendingRevocationsOf(family)).isZero();
  }

  /**
   * PR #36 review: a revoking transaction (a refresh that found the row, or another sign-out) holds
   * the family lock and has deleted the family's pending row but not committed. Sign-out's insert
   * of the same row waits on that tuple; it must give up after the lock timeout like the locked
   * attempt does, so sign-out answers 204 in bounded time while the holder still holds everything.
   * Whether the holder commits (family revoked) or rolls back (row back), the family ends.
   */
  @Test
  void aSignOutWhosePendingRowIsHeldByARevokingTransactionStillAnswers204InBoundedTime()
      throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    UUID family = familyOf(a);
    jdbc.update("INSERT INTO refresh_pending_revocation (family_id) VALUES (?)", family);

    Connection holder = holdFamilyLock(family);
    try (PreparedStatement s =
        holder.prepareStatement("DELETE FROM refresh_pending_revocation WHERE family_id = ?")) {
      s.setObject(1, family);
      s.executeUpdate();
    }
    AtomicBoolean lockHeld = new AtomicBoolean(true);
    long started = System.nanoTime();
    Future<Answered> request =
        pool.submit(() -> {
          Resp r = signOut(a);
          return new Answered(r, lockHeld.get());
        });
    try {
      // Two 2 s lock waits (the row, then the family) is the bound; 15 s is far above it. A
      // sign-out that waits on the row until the holder ends answers only after this release.
      request.get(15, TimeUnit.SECONDS);
    } catch (TimeoutException stillWaiting) {
      // Asserted below, after the release lets the sign-out finish.
    } finally {
      lockHeld.set(false);
      release(holder);
    }
    Answered answered = request.get(30, TimeUnit.SECONDS);
    long tookMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);

    assertThat(answered.whileLockHeld())
        .as("sign-out answered while the pending row and family lock were still held")
        .isTrue();
    assertThat(tookMillis).isLessThan(2 * AuthService.LOCK_WAIT.toMillis() + 3_000);
    assertThat(answered.resp().status()).isEqualTo(204);
    assertThat(answered.resp().headers().getFirst("Set-Cookie")).contains("Max-Age=0");
    // The holder rolled back, so the row is back and the next refresh ends the family.
    assertThat(pendingRevocationsOf(family)).isEqualTo(1);
    assertThat(refresh(a).status()).isEqualTo(401);
    assertThat(liveTokensIn(family)).isZero();
  }

  /**
   * The deliberate flood (PR #34 review): a holder of a live token keeps the family busy with
   * refreshes while the victim signs out. The sign-out still answers 204 and the family still ends
   * revoked, whoever wins the lock.
   */
  @Test
  void aRefreshStormDuringSignOutStillEndsWithTheFamilyRevoked() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    UUID family = familyOf(a);
    ExecutorService storm = Executors.newFixedThreadPool(4);
    java.util.concurrent.atomic.AtomicBoolean flooding =
        new java.util.concurrent.atomic.AtomicBoolean(true);
    try {
      Connection holder = holdFamilyLock(family);
      Resp answer;
      try {
        for (int i = 0; i < 4; i++) {
          storm.submit(() -> {
            while (flooding.get()) {
              refresh(a);
            }
            return null;
          });
        }
        awaitWaiterOn(family, pidOf(holder));
        answer = pool.submit(() -> signOut(a)).get(30, TimeUnit.SECONDS);
      } finally {
        release(holder);
      }
      assertThat(answer.status()).isEqualTo(204);
      // Let the storm run on the freed family for a moment.
      Thread.sleep(1_000);
    } finally {
      flooding.set(false);
      storm.shutdown();
      assertThat(storm.awaitTermination(30, TimeUnit.SECONDS)).isTrue();
    }

    assertThat(liveTokensIn(family)).isZero();
    assertThat(refresh(a).status()).isEqualTo(401);
    assertThat(pendingRevocationsOf(family)).isZero();
  }

  @Test
  void aRevokedTokensSignOutTakesNoFamilyLock() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    assertThat(signOut(a).status()).isEqualTo(204);
    UUID family = familyOf(a);

    Connection holder = holdFamilyLock(family);
    try {
      Future<Resp> request = pool.submit(() -> signOut(a));
      int waiters = maxWaitersWhile(request, family, pidOf(holder));

      assertThat(waiters).isZero();
      assertThat(request.get(5, TimeUnit.SECONDS).status()).isEqualTo(204);
    } finally {
      release(holder);
    }
  }

  /**
   * PR #36 review r2, M1: "expired and never rotated" is not final for sign-out. A refresh that
   * read the token as live just before expiry may still be committing its rotation; sign-out after
   * the expiry sees the committed, unrotated, expired row. It must still end the family, so the
   * successor the refresh commits is refused.
   */
  @Test
  void aSignOutAfterExpiryStillEndsARotationThatWasUncommittedAcrossTheExpiry() throws Exception {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    UUID family = familyOf(a);
    UUID user =
        jdbc.queryForObject(
            "SELECT user_id FROM refresh_token WHERE token_hash = ?", UUID.class, hashOf(a));
    jdbc.update(
        "UPDATE refresh_token SET expires_at = now() + interval '1 second' WHERE token_hash = ?",
        hashOf(a));

    // The refresh: family lock, token rotated, successor inserted, not committed.
    String successorRaw = "successor-" + UUID.randomUUID();
    Connection rotation = holdFamilyLock(family);
    try (PreparedStatement rotate =
            rotation.prepareStatement(
                "UPDATE refresh_token SET rotated_at = now() WHERE token_hash = ?");
        PreparedStatement insert =
            rotation.prepareStatement(
                "INSERT INTO refresh_token (id, user_id, family_id, token_hash, expires_at)"
                    + " VALUES (?, ?, ?, ?, now() + interval '30 days')")) {
      rotate.setString(1, hashOf(a));
      rotate.executeUpdate();
      insert.setObject(1, UUID.randomUUID());
      insert.setObject(2, user);
      insert.setObject(3, family);
      insert.setString(4, AuthService.sha256(successorRaw));
      insert.executeUpdate();
    }
    Resp answer;
    try {
      // The token's committed row is now expired and reads as never rotated.
      while (jdbc.queryForObject(
          "SELECT expires_at > now() FROM refresh_token WHERE token_hash = ?",
          Boolean.class,
          hashOf(a))) {
        Thread.sleep(50);
      }
      answer = pool.submit(() -> signOut(a)).get(15, TimeUnit.SECONDS);
      rotation.commit();
    } finally {
      release(rotation);
    }

    assertThat(answer.status()).isEqualTo(204);
    assertThat(refresh("refresh_token=" + successorRaw).status()).isEqualTo(401);
    assertThat(liveTokensIn(family)).isZero();
  }

  /** The anti-flood skip stays for a revoked token only: that state is final. */
  @Test
  void anExpiredUnrotatedTokensSignOutStillEndsItsFamily() {
    Resp up = signup();
    String a = AuthIT.refreshCookie(up);
    jdbc.update(
        "UPDATE refresh_token SET expires_at = now() - interval '1 second' WHERE token_hash = ?",
        hashOf(a));
    UUID family = familyOf(a);

    assertThat(signOut(a).status()).isEqualTo(204);

    assertThat(liveTokensIn(family)).isZero();
    assertThat(pendingRevocationsOf(family)).isZero();
  }
}
