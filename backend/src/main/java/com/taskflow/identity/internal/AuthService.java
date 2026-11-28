package com.taskflow.identity.internal;

import com.taskflow.identity.UserInfo;
import com.taskflow.shared.Ids;
import com.taskflow.shared.LockContention;
import com.taskflow.shared.LockTimeout;
import com.taskflow.shared.RateLimiter;
import com.taskflow.shared.TaskflowException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** Sign-up, sign-in, rotating refresh tokens and sign-out (AUTH-1, AUTH-2). */
@Service
class AuthService {

  static final int EMAIL_FAILURE_LIMIT = 5;
  static final Duration EMAIL_WINDOW = Duration.ofMinutes(15);
  static final int IP_ATTEMPT_LIMIT = 20;
  static final Duration IP_WINDOW = Duration.ofMinutes(1);

  /**
   * How long a refresh or sign-out waits for its family lock before giving up with 503 (mapped by
   * ProblemDetailsHandler from 55P03), so a busy family cannot hold pool connections indefinitely.
   */
  static final Duration LOCK_WAIT = Duration.ofSeconds(2);

  /** An issued session: the access token plus the raw refresh token for the cookie. */
  record Session(UserInfo user, String accessToken, long expiresIn, String refreshToken) {}

  private record StoredRefresh(
      UUID id,
      UUID userId,
      UUID familyId,
      boolean expired,
      boolean revoked,
      boolean rotated,
      boolean inGrace) {}

  private static final Logger log = LoggerFactory.getLogger(AuthService.class);

  private final JdbcTemplate jdbc;
  private final TransactionTemplate tx;
  private final JwtService jwt;
  private final JwtProperties properties;
  private final RateLimiter limiter;
  private final RefreshSuccessor successors;
  private final PasswordEncoder encoder = new BCryptPasswordEncoder();
  private final SecureRandom random = new SecureRandom();
  private final String dummyHash = encoder.encode("not-a-real-password");

  AuthService(
      JdbcTemplate jdbc,
      PlatformTransactionManager transactionManager,
      JwtService jwt,
      JwtProperties properties,
      RateLimiter limiter,
      RefreshSuccessor successors) {
    this.jdbc = jdbc;
    this.tx = new TransactionTemplate(transactionManager);
    this.jwt = jwt;
    this.properties = properties;
    this.limiter = limiter;
    this.successors = successors;
  }

  Session signUp(String email, String password, String displayName) {
    String normalized = normalize(email);
    UUID id = Ids.newId();
    try {
      return tx.execute(status -> {
        jdbc.update(
            "INSERT INTO app_user (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)",
            id,
            normalized,
            encoder.encode(password),
            displayName.trim());
        return startSession(new UserInfo(id, normalized, displayName.trim()), UUID.randomUUID());
      });
    } catch (DuplicateKeyException e) {
      throw TaskflowException.conflict("auth.email_taken", "That email is already registered");
    }
  }

  Session signIn(String email, String password, String ip) {
    String normalized = normalize(email);
    String emailKey = "signin:email:" + normalized;
    RateLimiter.Decision byIp = limiter.hit("signin:ip:" + ip, IP_ATTEMPT_LIMIT, IP_WINDOW);
    if (!byIp.allowed()) {
      throw rateLimited(byIp.retryAfterSeconds());
    }
    RateLimiter.Decision byEmail = limiter.peek(emailKey, EMAIL_FAILURE_LIMIT, EMAIL_WINDOW);
    if (!byEmail.allowed()) {
      throw rateLimited(byEmail.retryAfterSeconds());
    }
    Optional<UserRow> user =
        jdbc
            .query(
                "SELECT id, email, display_name, password_hash FROM app_user WHERE lower(email) = ?"
                    + " AND kind = 'HUMAN'",
                (rs, i) ->
                    new UserRow(
                        new UserInfo(
                            rs.getObject("id", UUID.class),
                            rs.getString("email"),
                            rs.getString("display_name")),
                        rs.getString("password_hash")),
                normalized)
            .stream()
            .findFirst();
    boolean ok =
        encoder.matches(password, user.map(UserRow::hash).orElse(dummyHash)) && user.isPresent();
    if (!ok) {
      limiter.hit(emailKey, EMAIL_FAILURE_LIMIT, EMAIL_WINDOW);
      throw new TaskflowException(
          HttpStatus.UNAUTHORIZED, "auth.invalid_credentials", "Wrong email or password");
    }
    limiter.reset(emailKey);
    return tx.execute(status -> startSession(user.get().info(), UUID.randomUUID()));
  }

  /**
   * Rotates the refresh token; presenting a rotated one revokes its family, except the token
   * rotated less than {@code refreshReuseGrace} ago whose successor is still unused: that replay
   * gets the same successor back (decision 010: a reload that lost the rotation response, or two
   * tabs).
   */
  Session refresh(String rawToken) {
    if (rawToken == null || rawToken.isBlank()) {
      throw invalidRefresh();
    }
    String hash = sha256(rawToken);
    enum Outcome {
      OK,
      REUSED,
      SIGNED_OUT,
      INVALID
    }
    record Result(Outcome outcome, Session session) {}
    long graceMillis = properties.refreshReuseGrace().toMillis();
    Result result =
        tx.execute(status -> {
          LockTimeout.set(jdbc, LOCK_WAIT);
          Optional<UUID> family = lockLiveFamilyOf(hash);
          if (family.isEmpty()) {
            return new Result(Outcome.INVALID, null);
          }
          // A sign-out that could not take the lock left this row (decision 010): end the family
          // now, before any rotation or grace replay can hand out a token.
          if (pendingRevocation(family.get())) {
            revokeFamily(family.get());
            log.info("Refresh refused: family {} was signed out; revoked now", family.get());
            return new Result(Outcome.SIGNED_OUT, null);
          }
          // The family lock already orders every request on this family; FOR UPDATE stays as a
          // second guard on the row itself.
          List<StoredRefresh> found =
              jdbc.query(
                  "SELECT id, user_id, family_id, expires_at <= now() AS expired, revoked_at IS NOT"
                      + " NULL AS revoked,"
                      + " rotated_at IS NOT NULL AS rotated, rotated_at > now() - (? * interval '1"
                      + " millisecond') AS in_grace FROM refresh_token WHERE token_hash = ? FOR"
                      + " UPDATE",
                  (rs, i) ->
                      new StoredRefresh(
                          rs.getObject("id", UUID.class),
                          rs.getObject("user_id", UUID.class),
                          rs.getObject("family_id", UUID.class),
                          rs.getBoolean("expired"),
                          rs.getBoolean("revoked"),
                          rs.getBoolean("rotated"),
                          rs.getBoolean("in_grace")),
                  graceMillis,
                  hash);
          if (found.isEmpty()) {
            return new Result(Outcome.INVALID, null);
          }
          StoredRefresh stored = found.get(0);
          // Expiry is judged on the database clock, like the grace window (decision 010).
          boolean live = !stored.revoked() && !stored.expired();
          String successor = successors.of(rawToken);
          if (live && !stored.rotated()) {
            // The user is checked first, so a refused token is never left rotated with no
            // successor.
            Optional<UserInfo> user = humanUser(stored.userId());
            if (user.isEmpty()) {
              return new Result(Outcome.INVALID, null);
            }
            jdbc.update("UPDATE refresh_token SET rotated_at = now() WHERE id = ?", stored.id());
            insertRefresh(user.get().id(), stored.familyId(), successor);
            return new Result(Outcome.OK, session(user.get(), successor));
          }
          if (live && graceMillis > 0 && stored.inGrace() && isUnusedLive(stored, successor)) {
            Optional<UserInfo> user = humanUser(stored.userId());
            if (user.isEmpty()) {
              return new Result(Outcome.INVALID, null);
            }
            log.info(
                "Refresh token replayed within the grace window; family {}", stored.familyId());
            return new Result(Outcome.OK, session(user.get(), successor));
          }
          revokeFamily(stored.familyId());
          return new Result(Outcome.REUSED, null);
        });
    if (result.outcome() == Outcome.OK) {
      return result.session();
    }
    throw invalidRefresh();
  }

  /** True when the family's only live token is {@code successor}, still unrotated and unexpired. */
  private boolean isUnusedLive(StoredRefresh stored, String successor) {
    List<String> live =
        jdbc.queryForList(
            "SELECT token_hash FROM refresh_token WHERE family_id = ? AND rotated_at IS NULL AND"
                + " revoked_at IS NULL AND expires_at > now() FOR UPDATE",
            String.class,
            stored.familyId());
    return live.size() == 1 && RefreshSuccessor.sameHash(sha256(successor), live.get(0));
  }

  private Optional<UserInfo> humanUser(UUID id) {
    return jdbc
        .query(
            "SELECT id, email, display_name FROM app_user WHERE id = ? AND kind = 'HUMAN'",
            (rs, i) ->
                new UserInfo(
                    rs.getObject("id", UUID.class),
                    rs.getString("email"),
                    rs.getString("display_name")),
            id)
        .stream()
        .findFirst();
  }

  /**
   * Revokes the token's family. A revoked token has nothing live in its family, so it returns
   * without the family lock (an expired, never-rotated one does not: a rotation of it may still be
   * committing, PR #36 review r2). Otherwise it first records a pending revocation for the family,
   * without the family lock but bounded by the lock timeout (decision 010; a row held by a revoking
   * transaction ends the family anyway), then makes one locked revoke attempt. If that attempt
   * fails (lock contention or any other error), the pending row stands and the next refresh of any
   * token in the family revokes it, so sign-out still answers normally. If another transaction held
   * the row and the locked attempt fails too, it answers normally only when a plain read shows the
   * family is sure to end (ClickUp 14yq6g3353g). Otherwise the family can stay live: that is logged
   * at ERROR with the family id and answers 503.
   *
   * <p>Every log line names the family (or, before it is known, a prefix of the token hash), never
   * the raw token, and carries no stack: the exception is replaced by a handled 503, so the
   * container logs nothing more.
   */
  void signOut(String rawToken) {
    if (rawToken == null || rawToken.isBlank()) {
      return;
    }
    String hash = sha256(rawToken);
    Optional<UUID> found;
    try {
      found = unrevokedFamilyOf(hash);
    } catch (RuntimeException e) {
      log.error(
          "Sign-out could not look up the family of token hash {}... ({}); it stays live until it"
              + " expires",
          hash.substring(0, HASH_PREFIX),
          describe(e));
      log.debug("Sign-out family lookup failure", e);
      throw signOutIncomplete();
    }
    if (found.isEmpty()) {
      return;
    }
    UUID family = found.get();
    RuntimeException pendingFailure = null;
    RuntimeException pendingContention = null;
    try {
      // Its own short transaction, so the lock timeout bounds it: the insert waits on a
      // transaction that holds this family's row (a revocation deleting it), never forever.
      tx.executeWithoutResult(status -> {
        LockTimeout.set(jdbc, LOCK_WAIT);
        jdbc.update(
            "INSERT INTO refresh_pending_revocation (family_id) VALUES (?) ON CONFLICT DO NOTHING",
            family);
      });
    } catch (RuntimeException e) {
      if (LockContention.isContention(e)) {
        // Another transaction holds this family's row: usually a revocation deleting it (its
        // commit revokes the family, its rollback puts the row back), but an uncommitted insert
        // that rolls back leaves nothing. Checked below if the locked attempt fails too.
        pendingContention = e;
      } else {
        pendingFailure = e;
      }
    }
    try {
      tx.executeWithoutResult(status -> {
        LockTimeout.set(jdbc, LOCK_WAIT);
        lockFamily(family);
        revokeFamily(family);
      });
    } catch (RuntimeException e) {
      if (pendingFailure == null && pendingContention != null && !familySureToEnd(family)) {
        pendingFailure = pendingContention;
      }
      if (pendingFailure == null) {
        // Our own row stands, or (contention on both) the family was confirmed to end without it.
        log.warn(
            pendingContention == null
                ? "Sign-out could not revoke family {} now ({}); its pending revocation ends it on"
                    + " the next refresh"
                : "Sign-out could not revoke family {} now ({}); it ends without this request:"
                    + " another transaction holds its pending row, or it has no live token",
            family,
            describe(e));
        log.debug("Sign-out locked revoke failure", e);
        return;
      }
      log.error(
          "Sign-out could not revoke family {} (pending row: {}; revoke: {}); it stays live until"
              + " it expires",
          family,
          describe(pendingFailure),
          describe(e));
      log.debug("Sign-out pending row failure", pendingFailure);
      log.debug("Sign-out locked revoke failure", e);
      throw signOutIncomplete();
    }
    if (pendingFailure != null) {
      log.warn(
          "Sign-out revoked family {} but could not record its pending revocation ({})",
          family,
          describe(pendingFailure));
    }
  }

  /**
   * Whether the family ends without this request: it has no live token, or its pending row is
   * committed (a revocation still holding it either commits, ending the family, or rolls back,
   * leaving the row). A plain read takes no lock, so it never waits; if it fails, the answer is no
   * (ClickUp 14yq6g3353g, PR #36 /code-review).
   */
  private boolean familySureToEnd(UUID family) {
    try {
      return Boolean.TRUE.equals(
          jdbc.queryForObject(
              "SELECT EXISTS (SELECT 1 FROM refresh_pending_revocation WHERE family_id = ?) OR NOT"
                  + " EXISTS (SELECT 1 FROM refresh_token WHERE family_id = ? AND revoked_at IS"
                  + " NULL)",
              Boolean.class,
              family,
              family));
    } catch (RuntimeException e) {
      log.debug("Sign-out could not check family {}", family, e);
      return false;
    }
  }

  /** Hex characters of the token hash a log line may carry before the family is known. */
  static final int HASH_PREFIX = 12;

  private static String describe(RuntimeException e) {
    return e.getClass().getSimpleName();
  }

  /**
   * Not {@link LockContention#busy()} on purpose: sign-out has already cleared the refresh cookie,
   * so a retry cannot help and the answer carries no Retry-After (AuthServiceSignOutTest asserts
   * it).
   */
  private static TaskflowException signOutIncomplete() {
    return new TaskflowException(
        HttpStatus.SERVICE_UNAVAILABLE,
        "request.busy",
        "Signed out on this device, but the session could not be ended everywhere");
  }

  private boolean pendingRevocation(UUID familyId) {
    return !jdbc.queryForList(
            "SELECT 1 FROM refresh_pending_revocation WHERE family_id = ?", Integer.class, familyId)
        .isEmpty();
  }

  /**
   * Takes the family lock of the token with {@code hash}; empty, without locking, when no such
   * token exists or it can never be honoured again. Every refresh and sign-out takes this lock
   * first, before any refresh_token row lock, so requests on one family run one after another: no
   * lock-order deadlock between the token row and the family-wide statements, and a sign-out never
   * misses a successor inserted by a concurrent rotation. family_id never changes, so reading it
   * without a lock is safe.
   *
   * <p>A revoked token, or an expired one that was never rotated, is refused before the lock
   * (ClickUp 14yq6g334r6), so flooding with it cannot queue requests on the family. Both states are
   * final, so the unlocked read cannot let a token through: a token read as live here is read again
   * under the lock. Revocation is always family-wide, so there is nothing left to revoke; an
   * expired, never-rotated token is its family's newest, so nothing after it can be live. An
   * expired token that was rotated still takes the lock and revokes its family as reuse.
   */
  private Optional<UUID> lockLiveFamilyOf(String hash) {
    Optional<UUID> family = liveFamilyOf(hash);
    family.ifPresent(this::lockFamily);
    return family;
  }

  /** The token's family, unless the token is revoked or expired and never rotated. */
  private Optional<UUID> liveFamilyOf(String hash) {
    return jdbc
        .queryForList(
            "SELECT family_id FROM refresh_token WHERE token_hash = ? AND revoked_at IS NULL"
                + " AND NOT (rotated_at IS NULL AND expires_at <= now())",
            UUID.class,
            hash)
        .stream()
        .findFirst();
  }

  /**
   * Sign-out's family lookup: the token's family unless the token is revoked (PR #36 review r2).
   * Only revocation is final here. "Expired and never rotated" is not: a refresh that read the
   * token as live just before its expiry may still be committing a rotation, and its successor must
   * end with the family. Such a token therefore takes the pending row and the locked revoke too.
   */
  private Optional<UUID> unrevokedFamilyOf(String hash) {
    return jdbc
        .queryForList(
            "SELECT family_id FROM refresh_token WHERE token_hash = ? AND revoked_at IS NULL",
            UUID.class,
            hash)
        .stream()
        .findFirst();
  }

  /** Transaction-scoped advisory lock per family, keyed like AutomationAuthorsImpl's lock. */
  private void lockFamily(UUID familyId) {
    jdbc.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", rs -> {}, familyLockKey(familyId));
  }

  /** The family lock's key; tests that hold the lock take it from here, so the two cannot drift. */
  static String familyLockKey(UUID familyId) {
    return "refresh_family:" + familyId;
  }

  private record UserRow(UserInfo info, String hash) {}

  /**
   * Revokes every token of the family and drops its pending revocation, if any: revocation is final
   * (a revoked token is refused before the lock and no token is ever added to a revoked family), so
   * the row has nothing left to guard. Call under the family lock.
   */
  private void revokeFamily(UUID familyId) {
    jdbc.update(
        "UPDATE refresh_token SET revoked_at = now() WHERE family_id = ? AND revoked_at IS NULL",
        familyId);
    jdbc.update("DELETE FROM refresh_pending_revocation WHERE family_id = ?", familyId);
  }

  private Session startSession(UserInfo user, UUID familyId) {
    byte[] bytes = new byte[32];
    random.nextBytes(bytes);
    String raw = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    insertRefresh(user.id(), familyId, raw);
    return session(user, raw);
  }

  private void insertRefresh(UUID userId, UUID familyId, String raw) {
    // Expiry from the database clock, the one that later judges it.
    jdbc.update(
        "INSERT INTO refresh_token (id, user_id, family_id, token_hash, expires_at) VALUES (?, ?,"
            + " ?, ?, now() + (? * interval '1 millisecond'))",
        Ids.newId(),
        userId,
        familyId,
        sha256(raw),
        properties.refreshTtl().toMillis());
  }

  private Session session(UserInfo user, String rawRefresh) {
    return new Session(
        user, jwt.issue(user.id(), user.email()), jwt.expiresInSeconds(), rawRefresh);
  }

  private static TaskflowException invalidRefresh() {
    return new TaskflowException(
        HttpStatus.UNAUTHORIZED, "auth.invalid_refresh", "The refresh token is invalid or expired");
  }

  private static TaskflowException rateLimited(long retryAfter) {
    return new TaskflowException(
            HttpStatus.TOO_MANY_REQUESTS, "auth.rate_limited", "Too many sign-in attempts")
        .header("Retry-After", String.valueOf(retryAfter));
  }

  private static String normalize(String email) {
    return email.trim().toLowerCase(java.util.Locale.ROOT);
  }

  static String sha256(String value) {
    try {
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }
}
