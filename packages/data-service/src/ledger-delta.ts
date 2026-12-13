import { timingSafeEqual } from "node:crypto";
import { errorCodeOf, firstRow, refuse } from "./gate-support";
import { MAX_LEDGER_HISTORY, isCanonicalLedgerSeq, isCanonicalMigrationId, type MigrationCandidate } from "./migration-ledger";
import type { LockClient } from "./project-lock";
import { verifyDisciplinedSession } from "./session-discipline";

/**
 * The ledger delta: the authorship gate that `migration-ledger.ts` explicitly does not provide
 * (ADR 0009, Block 2, requirement 1). `_app` can insert any row it likes and `manyforge.apply` runs its
 * SQL, so the ledger is only what `_app` claims. What makes a *recorded* migration trustworthy is that
 * the platform itself compares the ledger before the tenant SQL ran with the ledger after the
 * platform's own insert, inside the same transaction, and refuses anything but exactly one added row
 * equal to the candidate.
 *
 * **Sequence the runner follows (this module is only the two reads).**
 * 1. `BEGIN ISOLATION LEVEL READ COMMITTED`; take the project lock.
 * 2. {@link captureLedgerBaseline}: before any tenant SQL.
 * 3. `decideMigrationFromLedger`, then the tenant SQL through `manyforge.apply`.
 * 4. `restoreSessionDiscipline`, then the catalog post-check.
 * 5. The platform's own `INSERT INTO manyforge.migrations (id, checksum) VALUES (...)`: plain, with **no
 *    `ON CONFLICT`**, and any error from it is a failure of the migration.
 * 6. {@link verifyLedgerDelta}, then `COMMIT` (or `ROLLBACK`, which discards the tenant SQL and the row).
 *
 * **What it proves.** After step 5 the ledger is the baseline plus exactly one row, whose `id` and
 * `checksum` are the candidate's, and whose `seq` is above every baseline `seq` (so ids still increase
 * along `seq` and the history stays valid for the next decision). Every baseline row is unchanged: same
 * `id`, `checksum` and `seq`, none removed. That is checked against a count and a SHA-256 over
 * per-row digests, not against stored rows, so the baseline is small (at most {@link MAX_LEDGER_HISTORY}
 * rows are ever hashed) and cannot be reconstructed from.
 *
 * **Why "written by the platform's statement" holds.** The ledger's `id` is its primary key. If the tenant
 * SQL had already written a row with the candidate's id, step 5 would fail with a unique violation and
 * the migration would roll back, and a row with another id is "a second added row". So when step 5
 * succeeds, the candidate's row is the platform's. That reasoning depends on step 5 having no
 * `ON CONFLICT`; this module cannot see the insert, and a runner that adds one voids the argument. The
 * check also does not prove *when* inside the transaction a row was written, only what the end state is.
 *
 * **What it does not cover.** `applied_at` is not compared (it is not part of a migration's identity). A
 * concurrent writer that ignored the project lock and committed between steps 2 and 6 shows up as a
 * changed baseline (READ COMMITTED sees it) and fails closed. Server cost is bounded in what is returned
 * (a few numbers) and in how many rows are hashed (at most {@link MAX_LEDGER_HISTORY} + 1), not in
 * heap reads or elapsed time, which are the connection's `statement_timeout`.
 *
 * **Both functions** start with the session proof of `verifyDisciplinedSession` (the trusted search path,
 * the project's `_app` login, `READ COMMITTED`, not read-only, the project lock held in `ExclusiveLock`
 * mode), because their statements use operators. That includes `captureLedgerBaseline`, which runs
 * **before** any tenant SQL and therefore **requires a trusted, pinned connection** (`openTrustedClient`:
 * `search_path` exactly `pg_catalog, pg_temp` from the start): on an untrusted session it answers
 * `ledger_delta_precondition_failed` and reads nothing. The two timeouts are not part of that proof (the
 * baseline is read before `restoreSessionDiscipline` pins them); they are whatever the caller's fresh
 * connection carries, and the later reads run under the ones the restore pinned. Only calls to the database sit inside `try`. A candidate or baseline that no caller can
 * legitimately build throws before any query; every database condition is a fixed code.
 */

const MAX_ID_BYTES = 79;
const CHECKSUM_BYTES = 32;
const DIGEST = /^[0-9a-f]{64}$/;
const CHECKSUM_HEX = /^[0-9a-f]{64}$/;

export type LedgerDeltaCode =
  /** The session is not the proved migration session (see `verifyDisciplinedSession`). */
  | "ledger_delta_precondition_failed"
  /** A query failed; `errorCode` is the SQLSTATE or Node code. */
  | "ledger_delta_query_failed"
  /** More than {@link MAX_LEDGER_HISTORY} rows. */
  | "ledger_delta_too_large"
  /** A row has an id over 79 bytes or a checksum that is not 32 bytes, or the answer cannot be read. */
  | "ledger_delta_invalid"
  /** A row that was in the baseline is gone, changed, or another row was added. */
  | "ledger_delta_baseline_changed"
  /** No row with the candidate's id. */
  | "ledger_delta_candidate_missing"
  /** The candidate's id is there more than once or with another checksum. */
  | "ledger_delta_candidate_mismatch"
  /** The candidate's `seq` is not above every baseline `seq`. */
  | "ledger_delta_seq_not_after_baseline";

/** The ledger before the tenant SQL: how many rows, the highest `seq`, and a digest of all of them. */
export type LedgerBaseline = {
  readonly count: number;
  /** Canonical decimal of the largest `seq`, or null for an empty ledger. */
  readonly maxSeq: string | null;
  /** 64 lowercase hex characters. */
  readonly digest: string;
};

export type LedgerBaselineResult =
  | { readonly ok: true; readonly baseline: LedgerBaseline }
  | { readonly ok: false; readonly code: LedgerDeltaCode; readonly errorCode?: string };

export type LedgerDeltaResult =
  | { readonly ok: true; readonly ledgerSize: number }
  | { readonly ok: false; readonly code: LedgerDeltaCode; readonly errorCode?: string };

/**
 * One statement (one snapshot), used for the baseline (`$1` NULL: no row is the candidate) and for the
 * delta (`$1` the candidate's id). `$2` is {@link MAX_LEDGER_HISTORY} + 1: more rows than that are
 * refused without being hashed. Values are cut to what can be valid before they are hashed: an id over
 * 79 bytes or a checksum that is not 32 bytes make the row `malformed` and contribute nothing. No
 * backslash literal (`decode('00', 'hex')` is the separator), no locale-dependent output: the digest is
 * the same under any session setting a migration could have changed. Rows are ordered by `seq`, then by
 * their own digest in the C collation.
 */
const SUMMARY_SQL = `WITH r AS (
  SELECT m.id AS id, m.checksum AS checksum, m.seq AS seq
    FROM "manyforge"."migrations" AS m
   LIMIT $2::pg_catalog.int4
), v AS (
  SELECT r.seq AS seq,
         COALESCE(r.id = $1::pg_catalog.text, false) AS is_candidate,
         (pg_catalog.octet_length(r.id) > ${String(MAX_ID_BYTES)} OR pg_catalog.octet_length(r.checksum) <> ${String(CHECKSUM_BYTES)}) AS malformed,
         CASE WHEN pg_catalog.octet_length(r.checksum) = ${String(CHECKSUM_BYTES)} THEN pg_catalog.encode(r.checksum, 'hex') END AS checksum_hex,
         CASE WHEN pg_catalog.octet_length(r.id) <= ${String(MAX_ID_BYTES)} AND pg_catalog.octet_length(r.checksum) = ${String(CHECKSUM_BYTES)}
              THEN pg_catalog.encode(pg_catalog.sha256(
                     pg_catalog.convert_to(r.id, 'UTF8') || pg_catalog.decode('00', 'hex')
                     || r.checksum || pg_catalog.decode('00', 'hex')
                     || pg_catalog.convert_to(r.seq::pg_catalog.text, 'UTF8')), 'hex') END AS h
    FROM r
)
SELECT
  pg_catalog.count(*)::pg_catalog.int4 AS total,
  (pg_catalog.count(*) FILTER (WHERE v.malformed))::pg_catalog.int4 AS malformed,
  (pg_catalog.count(*) FILTER (WHERE NOT v.is_candidate))::pg_catalog.int4 AS others,
  (pg_catalog.max(v.seq) FILTER (WHERE NOT v.is_candidate))::pg_catalog.text AS others_max_seq,
  pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    COALESCE(pg_catalog.string_agg(v.h, '' ORDER BY v.seq, v.h COLLATE pg_catalog."C") FILTER (WHERE NOT v.is_candidate AND NOT v.malformed), ''),
    'UTF8')), 'hex') AS others_digest,
  (pg_catalog.count(*) FILTER (WHERE v.is_candidate))::pg_catalog.int4 AS candidate_rows,
  (pg_catalog.min(v.checksum_hex) FILTER (WHERE v.is_candidate))::pg_catalog.text AS candidate_checksum_hex,
  (pg_catalog.min(v.seq) FILTER (WHERE v.is_candidate))::pg_catalog.text AS candidate_seq
FROM v`;

type Summary = {
  readonly total: number;
  readonly malformed: number;
  readonly others: number;
  readonly othersMaxSeq: string | null;
  readonly othersDigest: string;
  readonly candidateRows: number;
  readonly candidateChecksumHex: string | null;
  readonly candidateSeq: string | null;
};

type SummaryOutcome =
  | { readonly ok: true; readonly summary: Summary }
  | { readonly ok: false; readonly code: LedgerDeltaCode; readonly errorCode?: string };

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

async function readSummary(client: LockClient, projectId: string, candidateId: string | null): Promise<SummaryOutcome> {
  const session = await verifyDisciplinedSession(client, projectId);
  if (!session.ok) {
    return session.code === "session_statement_failed"
      ? refuse("ledger_delta_query_failed", session.errorCode)
      : refuse("ledger_delta_precondition_failed");
  }

  let result: { rows?: unknown };
  try {
    result = await client.query(SUMMARY_SQL, [candidateId, MAX_LEDGER_HISTORY + 1]);
  } catch (error) {
    return refuse("ledger_delta_query_failed", errorCodeOf(error));
  }
  const row = firstRow(result);
  if (row === undefined) return refuse("ledger_delta_invalid");
  const { total, malformed, others, others_max_seq: maxSeq, others_digest: digest, candidate_rows: candidateRows } = row;
  const { candidate_checksum_hex: candidateChecksumHex, candidate_seq: candidateSeq } = row;
  if (!isCount(total) || !isCount(malformed) || !isCount(others) || !isCount(candidateRows)) return refuse("ledger_delta_invalid");
  if (total > MAX_LEDGER_HISTORY) return refuse("ledger_delta_too_large");
  if (malformed > 0) return refuse("ledger_delta_invalid");
  if (typeof digest !== "string" || !DIGEST.test(digest)) return refuse("ledger_delta_invalid");
  if (maxSeq !== null && !isCanonicalLedgerSeq(maxSeq)) return refuse("ledger_delta_invalid");
  if (candidateChecksumHex !== null && (typeof candidateChecksumHex !== "string" || !CHECKSUM_HEX.test(candidateChecksumHex))) {
    return refuse("ledger_delta_invalid");
  }
  if (candidateSeq !== null && !isCanonicalLedgerSeq(candidateSeq)) return refuse("ledger_delta_invalid");
  return {
    ok: true,
    summary: { total, malformed, others, othersMaxSeq: maxSeq as string | null, othersDigest: digest, candidateRows, candidateChecksumHex: candidateChecksumHex as string | null, candidateSeq: candidateSeq as string | null },
  };
}

/**
 * Captures the ledger before the tenant SQL runs. Read-only; call it in the migration transaction,
 * after the project lock, on the proved `_app` session. A ledger that is oversized or has a malformed
 * row is refused: the platform cannot reason about it.
 */
export async function captureLedgerBaseline(client: LockClient, projectId: string): Promise<LedgerBaselineResult> {
  const outcome = await readSummary(client, projectId, null);
  if (!outcome.ok) return outcome;
  const { summary } = outcome;
  const baseline: LedgerBaseline = Object.freeze({ count: summary.others, maxSeq: summary.othersMaxSeq, digest: summary.othersDigest });
  return { ok: true, baseline };
}

/** Reads each field once and copies; throws for a baseline that {@link captureLedgerBaseline} could not have produced. */
function snapshotBaseline(baseline: LedgerBaseline): LedgerBaseline {
  if (typeof baseline !== "object" || baseline === null) throw new TypeError("baseline must be an object");
  const count: unknown = baseline.count;
  const maxSeq: unknown = baseline.maxSeq;
  const digest: unknown = baseline.digest;
  if (!isCount(count) || count > MAX_LEDGER_HISTORY) throw new RangeError("baseline count is out of range");
  if (typeof digest !== "string" || !DIGEST.test(digest)) throw new RangeError("baseline digest must be 64 lowercase hex characters");
  if (maxSeq !== null && !isCanonicalLedgerSeq(maxSeq)) throw new RangeError("baseline maxSeq must be null or a canonical seq");
  if ((count === 0) !== (maxSeq === null)) throw new RangeError("baseline count and maxSeq disagree");
  return Object.freeze({ count, maxSeq, digest });
}

function snapshotCandidate(candidate: MigrationCandidate): { readonly id: string; readonly checksum: Buffer } {
  if (typeof candidate !== "object" || candidate === null) throw new TypeError("candidate must be an object");
  const id: unknown = candidate.id;
  const checksum: unknown = candidate.checksum;
  if (!isCanonicalMigrationId(id)) throw new RangeError("migration id is not canonical");
  if (!(checksum instanceof Uint8Array)) throw new TypeError("migration checksum must be a Uint8Array");
  if (checksum.length !== CHECKSUM_BYTES) throw new RangeError("migration checksum must be 32 bytes");
  const copy = Buffer.from(checksum);
  return Object.freeze({ id, checksum: copy });
}

/**
 * After the platform's own insert, requires the ledger to be `baseline` plus exactly the candidate's row
 * (see the module comment for what that proves). Read-only. Any non-ok answer means roll back.
 */
export async function verifyLedgerDelta(
  client: LockClient,
  projectId: string,
  baseline: LedgerBaseline,
  candidate: MigrationCandidate,
): Promise<LedgerDeltaResult> {
  // Everything that can only be a programming error happens here, before the first await.
  const before = snapshotBaseline(baseline);
  const wanted = snapshotCandidate(candidate);

  const outcome = await readSummary(client, projectId, wanted.id);
  if (!outcome.ok) return outcome;
  const { summary } = outcome;

  // Every row but the candidate's must be exactly the baseline: same count, same rows, same order key.
  if (summary.others !== before.count || summary.othersDigest !== before.digest || summary.othersMaxSeq !== before.maxSeq) {
    return refuse("ledger_delta_baseline_changed");
  }
  if (summary.candidateRows === 0) return refuse("ledger_delta_candidate_missing");
  if (
    summary.candidateRows !== 1 ||
    summary.candidateChecksumHex === null ||
    !timingSafeEqual(Buffer.from(summary.candidateChecksumHex, "hex"), wanted.checksum)
  ) {
    return refuse("ledger_delta_candidate_mismatch");
  }
  if (summary.candidateSeq === null || (before.maxSeq !== null && !(BigInt(summary.candidateSeq) > BigInt(before.maxSeq)))) {
    return refuse("ledger_delta_seq_not_after_baseline");
  }
  return { ok: true, ledgerSize: before.count + 1 };
}
