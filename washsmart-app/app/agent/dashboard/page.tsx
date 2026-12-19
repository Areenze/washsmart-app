"use client";

/* /agent/dashboard — the field agent's home: referred partners and
 * commission under the locked structure (migration_051): ₦5,000
 * activation bonus split across 60/120 paid washes, ₦50/wash trail
 * for the partner's first 6 months, ₦30,000 cap per partner. */

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  AGENT_PARTNER_CAP_NGN,
  AGENT_TRAIL_MONTHS,
  AGENT_TRAIL_NGN,
  AGENT_TRANCHE_1_WASHES,
  AGENT_TRANCHE_2_WASHES,
  AGENT_TRANCHE_NGN,
  currentAgentSession,
  getAgentApplications,
  getAgentReferrals,
} from "@/lib/db/agents";
import type { Agent, AgentApplication, AgentReferral } from "@/lib/db/types";
import QRCode from "@/components/qrcode";

const ngn = (n: number) => `₦${Math.round(n).toLocaleString("en-NG")}`;

const DAY = 24 * 3600 * 1000;

type PartnerState =
  | "pending"
  | "awaiting-wash"
  | "earning"
  | "bonus2"
  | "capped"
  | "completed";

function partnerState(r: AgentReferral): PartnerState {
  if (!r.approved_at) return "pending";
  if (!r.first_wash_at) return "awaiting-wash";
  if (r.earned_ngn >= AGENT_PARTNER_CAP_NGN) return "capped";
  const act = new Date(r.first_wash_at).getTime();
  const now = Date.now();
  if (now < act + AGENT_TRAIL_MONTHS * 30.44 * DAY) return "earning";
  if (now < act + 9 * 30.44 * DAY && r.washes_9mo < AGENT_TRANCHE_2_WASHES)
    return "bonus2";
  return "completed";
}

const STATE_LABEL: Record<PartnerState, string> = {
  pending: "🕐 Awaiting approval",
  "awaiting-wash": "🚿 Awaiting first wash",
  earning: "✅ Earning",
  bonus2: "🎯 Bonus 2 still open",
  capped: "🏆 Cap reached",
  completed: "✔ Completed",
};

export default function AgentDashboard() {
  const [agent, setAgent] = useState<Agent | null>(null);
  const [referrals, setReferrals] = useState<AgentReferral[]>([]);
  const [applications, setApplications] = useState<AgentApplication[]>([]);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const [a, r, apps] = await Promise.all([
          currentAgentSession(),
          getAgentReferrals().catch(() => [] as AgentReferral[]),
          getAgentApplications().catch(() => [] as AgentApplication[]),
        ]);
        setAgent(a ?? null);
        setReferrals(r);
        setApplications(apps);
      } catch {
        setError("Couldn't load your dashboard. Check your connection.");
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  if (loading) return <p className="text-gray-400">Loading your dashboard…</p>;
  if (error) return <p className="font-semibold text-red-300">{error}</p>;

  const active = referrals.filter((r) => r.status === "approved");
  const totalWashes = referrals.reduce((s, r) => s + r.washes_total, 0);
  const earned = referrals.reduce((s, r) => s + r.earned_ngn, 0);

  return (
    <div>
      <p className="text-sm text-gray-400">FIELD AGENT</p>
      <h1 className="mt-1 text-2xl font-bold sm:text-3xl">
        Welcome{agent ? `, ${agent.name.split(" ")[0]}` : ""} 👋
      </h1>
      <p className="mt-1 text-sm text-gray-400">
        Your code <span className="font-mono font-bold text-[#48d87c]">{agent?.code}</span> — share
        it with car-wash owners when you sign them up.
      </p>

      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Partners referred" value={String(referrals.length)} />
        <Stat label="Active partners" value={String(active.length)} />
        <Stat label="Total washes" value={totalWashes.toLocaleString()} />
        <Stat label="Commission earned" value={ngn(earned)} sub="Paid monthly after reconciliation" />
      </div>

      {agent && (
        <div className="mt-8 rounded-3xl bg-[#111a14] p-6">
          <h2 className="text-lg font-bold">🔗 Your signup link</h2>
          <p className="mt-1 text-sm text-gray-400">
            Send this link to a car-wash owner, or let them scan the code.
            Your agent code is added automatically — you always get credit.
          </p>
          <div className="mt-4 flex max-w-full flex-wrap items-start gap-5">
            <div className="rounded-2xl bg-white p-3">
              <QRCode
                text={`https://washsmart.ng/join/apply?agent=${agent.code}`}
                size={148}
              />
            </div>
            <div className="min-w-0 flex-1 basis-full sm:min-w-56 sm:basis-auto">
              <p className="break-all rounded-xl bg-white/5 px-3 py-2 font-mono text-sm text-[#48d87c]">
                washsmart.ng/join/apply?agent={agent.code}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  onClick={() => {
                    navigator.clipboard
                      ?.writeText(
                        `https://washsmart.ng/join/apply?agent=${agent.code}`
                      )
                      .then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 2000);
                      })
                      .catch(() => {});
                  }}
                  className="rounded-full bg-[#20a957] px-4 py-2 text-sm font-bold text-white"
                >
                  {copied ? "✓ Copied" : "Copy link"}
                </button>
                <a
                  href={`https://wa.me/?text=${encodeURIComponent(
                    `Join WashSMART as a partner car wash — apply here (my agent code is added automatically): https://washsmart.ng/join/apply?agent=${agent.code}`
                  )}`}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-full bg-white/10 px-4 py-2 text-sm font-bold text-white"
                >
                  Share on WhatsApp
                </a>
              </div>
              <p className="mt-3 text-xs text-gray-500">
                Tip: screenshot the QR code and keep it on your phone — owners
                can scan it right at the wash.
              </p>
            </div>
          </div>
        </div>
      )}

      <h2 className="mb-4 mt-8 text-xl font-bold">My submissions</h2>
      {applications.length === 0 ? (
        <div className="rounded-3xl bg-[#111a14] p-8 text-center">
          <div className="text-4xl">📋</div>
          <p className="mt-3 font-bold">No applications yet</p>
          <p className="mt-1 text-sm text-gray-400">
            When a car wash applies with your code or your link, it appears
            here — pending, approved, or not approved — so you can follow up.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {applications.map((a) => (
            <div
              key={a.ref}
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[#111a14] p-5"
            >
              <div>
                <p className="font-bold">{a.businessName}</p>
                <p className="text-sm text-gray-400">
                  {a.area} · applied{" "}
                  {new Date(a.submittedAt).toLocaleDateString("en-NG", {
                    day: "numeric",
                    month: "short",
                    year: "numeric",
                  })}{" "}
                  · {a.ref}
                </p>
              </div>
              <span
                className={`rounded-full px-3 py-1 text-xs font-bold ${
                  a.status === "approved"
                    ? "bg-[#2ed06a]/15 text-[#48d87c]"
                    : a.status === "pending"
                      ? "bg-amber-400/15 text-amber-300"
                      : "bg-white/5 text-gray-400"
                }`}
              >
                {a.status === "approved"
                  ? "✅ Approved"
                  : a.status === "pending"
                    ? "🕐 Pending review"
                    : a.status === "rejected"
                      ? "❌ Not approved"
                      : a.status}
              </span>
            </div>
          ))}
        </div>
      )}

      <Link
        href="/agent/support"
        className="mt-8 flex items-center justify-between gap-3 rounded-3xl bg-[#111a14] p-6 transition-colors hover:bg-[#152219]"
      >
        <div>
          <h2 className="text-lg font-bold">🎧 Support</h2>
          <p className="mt-1 text-sm text-gray-400">
            Sign-in trouble, a partner who isn&apos;t showing, commission
            questions — file a ticket and the WashSMART team will respond.
          </p>
        </div>
        <span className="shrink-0 text-2xl text-[#48d87c]">→</span>
      </Link>

      <div className="mt-8 rounded-3xl bg-[#111a14] p-6">
        <h2 className="text-lg font-bold">💰 How you earn</h2>
        <p className="mt-1 text-sm leading-relaxed text-gray-400">
          For every partner you recruit: an{" "}
          <span className="font-bold text-gray-200">
            activation bonus of {ngn(AGENT_TRANCHE_NGN * 2)}
          </span>{" "}
          — {ngn(AGENT_TRANCHE_NGN)} when the partner reaches{" "}
          {AGENT_TRANCHE_1_WASHES} paid washes within 90 days of its first
          wash, and another {ngn(AGENT_TRANCHE_NGN)} at {AGENT_TRANCHE_2_WASHES}{" "}
          paid washes within 9 months — plus a{" "}
          <span className="font-bold text-gray-200">
            {ngn(AGENT_TRAIL_NGN)} trail on every paid wash
          </span>{" "}
          in the partner's first {AGENT_TRAIL_MONTHS} months. Capped at{" "}
          {ngn(AGENT_PARTNER_CAP_NGN)} per partner, paid monthly after
          settlement reconciliation.
        </p>
      </div>

      <h2 className="mb-4 mt-8 text-xl font-bold">Referred partners</h2>
      {referrals.length === 0 ? (
        <div className="rounded-3xl bg-[#111a14] p-8 text-center">
          <div className="text-4xl">🤝</div>
          <p className="mt-3 font-bold">No partners yet</p>
          <p className="mt-1 text-sm text-gray-400">
            When a car wash applies with your agent code, they'll appear here.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {referrals.map((r) => {
            const st = partnerState(r);
            const pct1 = Math.min(
              100,
              Math.round((r.washes_90d / AGENT_TRANCHE_1_WASHES) * 100)
            );
            const pct2 = Math.min(
              100,
              Math.round((r.washes_9mo / AGENT_TRANCHE_2_WASHES) * 100)
            );
            const trailEnd = r.first_wash_at
              ? new Date(
                  new Date(r.first_wash_at).getTime() +
                    AGENT_TRAIL_MONTHS * 30.44 * DAY
                )
              : null;
            const trailActive = trailEnd !== null && Date.now() < trailEnd.getTime();
            return (
              <div key={r.partner_id} className="rounded-2xl bg-[#111a14] p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-bold">{r.name}</p>
                    <p className="text-sm text-gray-400">
                      {r.area} · {r.washes_total} paid wash
                      {r.washes_total === 1 ? "" : "es"} ·{" "}
                      <span className="font-bold text-[#48d87c]">
                        {ngn(r.earned_ngn)} earned
                      </span>
                    </p>
                  </div>
                  <span className="rounded-full bg-white/5 px-3 py-1 text-xs font-bold text-gray-300">
                    {STATE_LABEL[st]}
                  </span>
                </div>
                {r.first_wash_at ? (
                  <div className="mt-3 space-y-3">
                    <div>
                      <div className="flex justify-between text-xs text-gray-400">
                        <span>
                          Bonus 1 — {ngn(AGENT_TRANCHE_NGN)} at{" "}
                          {AGENT_TRANCHE_1_WASHES} washes in 90 days
                        </span>
                        <span className="font-bold text-[#48d87c]">
                          {Math.min(r.washes_90d, AGENT_TRANCHE_1_WASHES)}/
                          {AGENT_TRANCHE_1_WASHES}
                        </span>
                      </div>
                      <div className="mt-1 h-2 overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-[#20a957]"
                          style={{ width: `${pct1}%` }}
                        />
                      </div>
                    </div>
                    <div>
                      <div className="flex justify-between text-xs text-gray-400">
                        <span>
                          Bonus 2 — {ngn(AGENT_TRANCHE_NGN)} at{" "}
                          {AGENT_TRANCHE_2_WASHES} washes in 9 months
                        </span>
                        <span className="font-bold text-[#48d87c]">
                          {Math.min(r.washes_9mo, AGENT_TRANCHE_2_WASHES)}/
                          {AGENT_TRANCHE_2_WASHES}
                        </span>
                      </div>
                      <div className="mt-1 h-2 overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-[#20a957]"
                          style={{ width: `${pct2}%` }}
                        />
                      </div>
                    </div>
                    <p className="text-xs text-gray-500">
                      {trailActive
                        ? `Trail active: +${ngn(AGENT_TRAIL_NGN)} per paid wash until ${trailEnd!.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" })} · ${r.washes_trail} trail washes so far`
                        : `Trail ended ${trailEnd!.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" })} · ${r.washes_trail} trail washes earned`}
                    </p>
                  </div>
                ) : (
                  <p className="mt-3 text-xs text-gray-500">
                    {r.approved_at
                      ? "Earnings start with this partner's first paid wash."
                      : "Earnings start once this partner is approved and completes its first paid wash."}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-2xl bg-[#111a14] p-5">
      <p className="text-sm text-gray-400">{label}</p>
      <p className="mt-1 text-2xl font-bold sm:text-3xl">{value}</p>
      {sub && <p className="mt-1 text-xs text-gray-500">{sub}</p>}
    </div>
  );
}
