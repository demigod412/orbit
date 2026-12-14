"use strict";

const { all, get, run, now } = require("./db");
const { uid } = require("./crypto");

const SEED_PHASES = [
  ["kyc_review", "Identity verification under review"],
  ["wallet_history", "Wallet transaction history review"],
  ["funds_lock", "Wallet funds being locked"],
  ["compliance", "Compliance review"],
  ["disbursement_pending", "Loan pending for disbursement"],
  ["disbursed", "Funds disbursed"],
  ["active", "Loan active"],
  ["repaid", "Loan repaid"]
];

const PHASE_STATES = ["pending", "in_progress", "done", "failed", "skipped"];
const DISBURSED_INDEX = SEED_PHASES.findIndex(([key]) => key === "disbursed");

function seedLoan(loanId) {
  if (get("SELECT id FROM loan_phases WHERE loan_id = ? LIMIT 1", loanId)) return;
  const stamp = now();
  SEED_PHASES.forEach(([key, label], index) => {
    run("INSERT INTO loan_phases (id, loan_id, key, label, state, sort, updated_at) VALUES (?,?,?,?,'pending',?,?)",
      uid("PH"), loanId, key, label, index + 1, stamp);
  });
}

function phasesFor(loanId) {
  return all("SELECT * FROM loan_phases WHERE loan_id = ? ORDER BY sort, updated_at", loanId);
}

function mapPhase(row) {
  return {
    id: row.id, key: row.key, label: row.label, state: row.state,
    note: row.note, sort: row.sort, updatedAt: row.updated_at
  };
}

// The public status is derived from the operator timeline. The stored value is
// only written here so existing filters keep working.
function deriveStatus(loanId) {
  const loan = get("SELECT status FROM loans WHERE id = ?", loanId);
  if (!loan) return "";
  if (loan.status === "Declined") return "Declined";
  const phases = phasesFor(loanId);
  const byKey = new Map(phases.map((phase) => [phase.key, phase.state]));
  if (byKey.get("repaid") === "done") return "Repaid";
  const throughDisbursed = SEED_PHASES.slice(0, DISBURSED_INDEX + 1);
  if (throughDisbursed.every(([key]) => byKey.get(key) === "done")) return "Active";
  if (phases.some((phase) => phase.state === "in_progress")) return "In review";
  return loan.status || "In review";
}

function applyStatus(loanId) {
  const status = deriveStatus(loanId);
  if (status) run("UPDATE loans SET status = ? WHERE id = ?", status, loanId);
  return status;
}

function slug(value) {
  return String(value || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "phase";
}

module.exports = { SEED_PHASES, PHASE_STATES, seedLoan, phasesFor, mapPhase, deriveStatus, applyStatus, slug };
