// Hand-off to the account builder.
//
// The real account builder is a private product and is NOT part of this repo. This module
// is the redacted stand-in: it records that a build was requested (a "queued" job) and
// logs the hand-off, nothing more. Everything the pipeline needs from the builder is the
// job id, which the "what happens next" page shows to the customer.
import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import { emit } from "../lib/events";
import type { IntakeProfile } from "../ai";

export type ProvisionJob = { id: string; lead_id: string; status: string; created_at: string };

export async function provision(leadId: string, profile: IntakeProfile): Promise<{ id: string; status: string }> {
  // A full uuid: the welcome page is addressed by job id, so it must not be guessable.
  const job = { id: randomUUID(), status: "queued" };
  getDb().prepare("INSERT INTO provision_jobs (id, lead_id, status, created_at) VALUES (?, ?, ?, ?)")
    .run(job.id, leadId, job.status, nowIso());
  emit({
    dir: "out", source: "provision", leadId,
    summary: `account build queued for ${profile.business_name} (builder internals redacted in this showcase)`,
    data: { job_id: job.id, status: job.status },
  });
  return job;
}

export const getJob = (id: string) =>
  (getDb().prepare("SELECT * FROM provision_jobs WHERE id = ?").get(id) as ProvisionJob | undefined) ?? null;

export const getJobByLead = (leadId: string) =>
  (getDb().prepare("SELECT * FROM provision_jobs WHERE lead_id = ? ORDER BY created_at LIMIT 1").get(leadId) as ProvisionJob | undefined) ?? null;
