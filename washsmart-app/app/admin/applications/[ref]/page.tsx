"use client";

/* /admin/applications/[ref] — application review: business verification,
 * site inspection checklist, then approve / reject.
 * Workflow: application → review → inspection → approval → activation. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { Badge, ConfirmDialog, EmptyState } from "@/components/ui";
import {
  approveApplication,
  fmtDate,
  getApplication,
  rejectApplication,
} from "@/lib/db/store";
import { getSupabase } from "@/lib/db/supabase";
import {
  emptyChecklist,
  getInspection,
  inspectionScore,
  saveInspection,
  INSPECTION_ITEMS,
  type ChecklistEntry,
  type Inspection,
} from "@/lib/db/admin";
import type { PartnerApplication } from "@/lib/db/types";

export default function ApplicationDetailPage() {
  const params = useParams<{ ref: string }>();
  const router = useRouter();
  const ref = decodeURIComponent(params.ref);
  const [app, setApp] = useState<PartnerApplication | null | undefined>(undefined);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [checklist, setChecklist] = useState<Record<string, ChecklistEntry>>(emptyChecklist());
  const [inspectorName, setInspectorName] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [acting, setActing] = useState(false);
  const [confirmKind, setConfirmKind] = useState<"approve" | "reject" | null>(null);
  // W-M5: approval succeeded but login creation / welcome email did not.
  // Kept on screen (with a retry) instead of navigating away silently.
  const [approveWarning, setApproveWarning] = useState<{
    partnerId: string;
    message: string;
  } | null>(null);
  const [retryingLogin, setRetryingLogin] = useState(false);
  const [verifyingBank, setVerifyingBank] = useState(false);
  const [bankVerifyMsg, setBankVerifyMsg] = useState<string | null>(null);

  /* Re-verify settlement bank name with Paystack (Mm, 2026-12-31):
   * applications submitted while resolution ran on test keys carry a
   * typed-in, unverified account name. This resolves the real name
   * (live resolve key), stores it, and marks the application verified.
   * Test-mode responses are shown but never stored as verified. */
  const reverifyBank = async () => {
    if (!app?.bank.bankCode || !app.bank.accountNumber) return;
    setVerifyingBank(true);
    setBankVerifyMsg(null);
    try {
      const { data: sess } = await getSupabase().auth.getSession();
      const res = await fetch("/api/banks/resolve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(sess.session
            ? { authorization: `Bearer ${sess.session.access_token}` }
            : {}),
        },
        body: JSON.stringify({
          accountNumber: app.bank.accountNumber,
          bankCode: app.bank.bankCode,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        setBankVerifyMsg(json.error ?? "Verification failed. Try again.");
        return;
      }
      if (json.testMode) {
        setBankVerifyMsg(
          `Paystack returned “${json.accountName}” in TEST mode — not stored as verified.`
        );
        return;
      }
      const { error } = await getSupabase()
        .from("partner_applications")
        .update({
          bank_account_name: json.accountName,
          bank_verified: true,
        })
        .eq("ref", ref);
      if (error) {
        setBankVerifyMsg(
          `Resolved “${json.accountName}” but saving failed: ${error.message}`
        );
        return;
      }
      setBankVerifyMsg(`✓ Verified with Paystack: ${json.accountName}`);
      await load();
    } catch {
      setBankVerifyMsg("Verification unavailable right now. Try again.");
    } finally {
      setVerifyingBank(false);
    }
  };

  const load = async () => {
    const [a, i] = await Promise.all([
      getApplication(ref).catch(() => null),
      getInspection(ref).catch(() => null),
    ]);
    setApp(a ?? null);
    setInspection(i);
    if (i) {
      setChecklist({ ...emptyChecklist(), ...i.checklist });
      setInspectorName(i.inspectorName);
      setNotes(i.notes);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref]);

  const setItem = (key: string, pass: boolean | null) =>
    setChecklist((c) => ({ ...c, [key]: { ...c[key], pass } }));
  const setNote = (key: string, note: string) =>
    setChecklist((c) => ({ ...c, [key]: { ...c[key], note } }));

  const persist = async (status: "in_progress" | "passed" | "failed") => {
    setSaving(true);
    try {
      const saved = await saveInspection({
        applicationRef: ref,
        checklist,
        inspectorName,
        notes,
        status,
      });
      setInspection(saved);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "Could not save inspection.");
    } finally {
      setSaving(false);
    }
  };

  /* Welcome email + partner login creation after approval. Returns a
   * human-readable problem string, or null when both succeeded.
   * W-M5: every failure is surfaced — a missing session token, a
   * non-ok HTTP status, an { ok: false } body, or a set-password
   * email that did not send. Nothing is swallowed. */
  const dispatchApprovalEmails = async (
    partnerId: string
  ): Promise<string | null> => {
    const { data: sess } = await getSupabase().auth.getSession();
    const token = sess.session?.access_token;
    if (!token)
      return "Your admin session token was missing, so the partner login and welcome email were not sent.";
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    const call = async (url: string, body: unknown) => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        const json = await res.json().catch(() => ({}));
        return { res, json };
      } catch {
        return { res: null, json: {} as Record<string, unknown> };
      }
    };
    const [welcome, login] = await Promise.all([
      call("/api/admin/welcome-partner", { ref }),
      call("/api/admin/partner-login", { partnerId }),
    ]);
    const problems: string[] = [];
    if (!login.res?.ok || login.json.ok !== true) {
      problems.push(
        `partner login was NOT created${
          typeof login.json.error === "string" ? ` (${login.json.error})` : ""
        } — the partner cannot sign in yet`
      );
    } else if (login.json.sent !== true) {
      problems.push(
        `partner login exists but the set-password email did not send${
          typeof login.json.emailError === "string"
            ? ` (${login.json.emailError})`
            : ""
        }`
      );
    }
    if (!welcome.res?.ok || welcome.json.ok !== true)
      problems.push("the welcome email did not send");
    return problems.length ? problems.join("; ") + "." : null;
  };

  const decide = async (kind: "approve" | "reject") => {
    if (!app || acting) return;
    setActing(true);
    try {
      if (kind === "approve") {
        const partnerId = await approveApplication(app.ref);
        // The audit row is written inside the approval RPC itself (A-M3).
        const problem = await dispatchApprovalEmails(partnerId);
        if (problem) {
          // Stay here with a persistent warning + retry (W-M5) instead
          // of navigating away as if everything succeeded. The partner
          // page's "Partner App login" section is the other retry path.
          setApproveWarning({ partnerId, message: problem });
          setActing(false);
          load();
          return;
        }
        router.push("/admin/applications");
      } else {
        await rejectApplication(app.ref);
        // Audit row written inside the rejection RPC (A-M3).
        router.push("/admin/applications");
      }
    } catch (e) {
      window.alert(e instanceof Error ? e.message : "Action failed.");
      setActing(false);
    }
  };

  const retryApprovalEmails = async () => {
    if (!approveWarning || retryingLogin) return;
    setRetryingLogin(true);
    const problem = await dispatchApprovalEmails(approveWarning.partnerId);
    setRetryingLogin(false);
    if (problem) {
      setApproveWarning({ ...approveWarning, message: problem });
    } else {
      setApproveWarning(null);
      router.push("/admin/applications");
    }
  };

  if (app === undefined) return <p className="text-gray-400">Loading…</p>;
  if (app === null)
    return (
      <EmptyState
        icon="🔍"
        title="Application not found"
        body="The reference may be wrong or the application was removed."
      />
    );

  const score = inspectionScore(checklist);
  const answered = INSPECTION_ITEMS.filter(
    (i) => checklist[i.key]?.pass !== null && checklist[i.key]?.pass !== undefined
  ).length;
  const inspectionPassed = inspection?.status === "passed";
  const isPending = app.status === "pending";
  // The inspection stays editable after approval — Mm's flow is often
  // approve first, then complete the inspection when the site visit
  // happens. Only a rejected application locks the checklist.
  const canInspect = isPending || app.status === "approved";

  return (
    <div className="mx-auto max-w-3xl">
      <Link
        href="/admin/applications"
        className="text-sm font-semibold text-[#48d87c]"
      >
        ← All applications
      </Link>

      {approveWarning && (
        <div className="mt-4 rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4">
          <p className="font-bold text-amber-200">
            Approved — but login/email dispatch failed
          </p>
          <p className="mt-1 text-sm text-amber-100/80">
            The partner is approved, however {approveWarning.message} Retry
            now, or use the &ldquo;Partner App login&rdquo; section on the
            partner&rsquo;s page.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={retryApprovalEmails}
              disabled={retryingLogin}
              className="rounded-full bg-amber-600 px-5 py-2 text-sm font-bold text-white disabled:opacity-60"
            >
              {retryingLogin ? "Retrying…" : "Retry login + emails"}
            </button>
            <Link
              href="/admin/applications"
              className="rounded-full border border-amber-300/50 px-5 py-2 text-sm font-bold text-amber-200"
            >
              Deal with it later
            </Link>
          </div>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-mono text-sm text-gray-500">{app.ref}</p>
          <h1 className="mt-1 text-3xl font-bold">{app.business.carWashName}</h1>
          <p className="mt-1 text-sm text-gray-400">
            Submitted {fmtDate(app.submittedAt)}
          </p>
          {app.termsAcceptedAt && (
            <p className="mt-1 text-sm text-gray-400">
              <span className="font-bold text-[#48d87c]">✓</span> Agreed to
              the partner terms {fmtDate(app.termsAcceptedAt)}
            </p>
          )}
        </div>
        <Badge
          tone={
            app.status === "approved"
              ? "green"
              : app.status === "rejected"
                ? "red"
                : "amber"
          }
        >
          {app.status.toUpperCase()}
        </Badge>
      </div>

      <div className="mt-6 rounded-3xl bg-[#111a14] p-6 shadow-sm">
        <Section h="Business information" />
        <Rows
          rows={[
            ["Car wash name", app.business.carWashName],
            ["Owner / manager", app.business.ownerName],
            ["Phone", app.business.phone],
            ["WhatsApp", app.business.whatsapp || "—"],
            ["Email", app.business.email],
            ["Agent code", app.agentCode || "—"],
            [
              "CAC registration",
              app.cacNumber
                ? `${app.cacType} ${app.cacNumber} (check on CAC public search)`
                : "Not registered",
            ],
          ]}
        />
        <Section h="Location" />
        <Rows
          rows={[
            ["Address", app.location.address],
            ["Area", app.location.area],
            ["LGA", app.location.lga],
            ["State", app.location.state],
            ["GPS", app.location.gps || "—"],
          ]}
        />
        {!app.location.gps && (
          <p className="mt-3 rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm text-amber-200">
            ⚠️ <strong>No GPS pin on this application.</strong> Without
            coordinates this partner gets no pin on the subscriber map —
            subscribers will only find them in the text list under the map.
            Get the location pin from the partner before or right after
            approving.
          </p>
        )}
        <Section h="Settlement bank" />
        <Rows
          rows={[
            ["Bank", app.bank.bankName || "—"],
            ["Account number", app.bank.accountNumber || "—"],
            [
              "Account name",
              app.bank.accountName
                ? `${app.bank.accountName}${app.bank.verified ? " ✓ verified with Paystack" : " (typed in — not verified)"}`
                : "—",
            ],
          ]}
        />
        {app.bank.bankCode && app.bank.accountNumber && (
          <div className="mt-3">
            <button
              onClick={reverifyBank}
              disabled={verifyingBank}
              className="rounded-xl bg-[#20a957] px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            >
              {verifyingBank
                ? "Verifying…"
                : app.bank.verified
                  ? "Re-verify bank name with Paystack"
                  : "Verify bank name with Paystack"}
            </button>
            {bankVerifyMsg && (
              <p className="mt-2 text-sm text-gray-300">{bankVerifyMsg}</p>
            )}
          </div>
        )}
        <Section h="Operations" />
        <Rows
          rows={[
            ["Opening hours", app.operations.openingHours || "—"],
            ["Wash bays", app.operations.washBays || "—"],
            ["Daily capacity", app.operations.dailyCapacity || "—"],
            ["Years operating", app.operations.yearsOperating || "—"],
            ["Staff count", app.operations.staffCount || "—"],
          ]}
        />
        <Section h="Services" />
        <div className="flex flex-wrap gap-2">
          {[...app.services, app.otherService].filter(Boolean).map((s) => (
            <span
              key={s}
              className="rounded-full bg-[#20a957]/10 px-3 py-1.5 text-sm font-semibold text-[#48d87c]"
            >
              {s}
            </span>
          ))}
        </div>
        <Section h="Verification photos" />
        <PhotoThumbs
          urls={[...app.photos.business, ...app.photos.location]}
        />
      </div>

      {/* ---------------- inspection ---------------- */}
      <div className="mt-4 rounded-3xl bg-[#111a14] p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-bold">🔍 Site inspection</h2>
          {inspection && (
            <Badge
              tone={
                inspection.status === "passed"
                  ? "green"
                  : inspection.status === "failed"
                    ? "red"
                    : "amber"
              }
            >
              {inspection.status.replace("_", " ").toUpperCase()} · {inspection.score}%
            </Badge>
          )}
        </div>

        {!inspection && canInspect ? (
          <div className="mt-4 text-center">
            <p className="text-sm text-gray-400">
              No inspection on file. Inspect the site against the 10-point
              checklist.
            </p>
            <button
              onClick={() => persist("in_progress")}
              disabled={saving}
              className="mt-4 rounded-full bg-[#20a957] px-8 py-3 font-bold text-white transition-all hover:bg-[#1a8a47] disabled:opacity-50"
            >
              {saving ? "Starting…" : "Start inspection"}
            </button>
          </div>
        ) : (
          <>
            <p className="mt-2 text-sm text-gray-400">
              {answered}/{INSPECTION_ITEMS.length} items answered · score {score}%
              {inspection?.inspectorName && ` · by ${inspection.inspectorName}`}
            </p>
            <div className="mt-4 space-y-3">
              {INSPECTION_ITEMS.map((item) => {
                const entry = checklist[item.key];
                return (
                  <div
                    key={item.key}
                    className="rounded-2xl bg-white/[0.03] p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="font-semibold">{item.label}</p>
                      {canInspect ? (
                        <div className="flex gap-2">
                          <button
                            onClick={() => setItem(item.key, true)}
                            className={`rounded-full px-4 py-1.5 text-xs font-bold transition-colors ${
                              entry.pass === true
                                ? "bg-[#20a957] text-white"
                                : "bg-white/5 text-gray-400 hover:bg-white/10"
                            }`}
                          >
                            ✓ Pass
                          </button>
                          <button
                            onClick={() => setItem(item.key, false)}
                            className={`rounded-full px-4 py-1.5 text-xs font-bold transition-colors ${
                              entry.pass === false
                                ? "bg-red-600 text-white"
                                : "bg-white/5 text-gray-400 hover:bg-white/10"
                            }`}
                          >
                            ✗ Fail
                          </button>
                        </div>
                      ) : (
                        <span
                          className={`text-sm font-bold ${
                            entry.pass ? "text-[#48d87c]" : "text-red-400"
                          }`}
                        >
                          {entry.pass ? "✓ Pass" : entry.pass === false ? "✗ Fail" : "—"}
                        </span>
                      )}
                    </div>
                    {canInspect ? (
                      <input
                        value={entry.note}
                        onChange={(e) => setNote(item.key, e.target.value)}
                        placeholder="Note (optional)"
                        className="mt-2 w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm outline-none placeholder:text-gray-500 focus:border-[#20a957]"
                      />
                    ) : (
                      entry.note && (
                        <p className="mt-1 text-sm text-gray-400">{entry.note}</p>
                      )
                    )}
                  </div>
                );
              })}
            </div>

            {canInspect && (
              <>
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-sm font-semibold">
                      Inspector name
                    </label>
                    <input
                      value={inspectorName}
                      onChange={(e) => setInspectorName(e.target.value)}
                      placeholder="Who inspected the site?"
                      className="w-full rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm outline-none placeholder:text-gray-500 focus:border-[#20a957]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-semibold">
                      Overall notes
                    </label>
                    <input
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="Summary, concerns, follow-ups…"
                      className="w-full rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm outline-none placeholder:text-gray-500 focus:border-[#20a957]"
                    />
                  </div>
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    onClick={() => persist("in_progress")}
                    disabled={saving}
                    className="rounded-full border border-white/10 px-5 py-2.5 text-sm font-bold text-gray-300 transition-colors hover:bg-white/5 disabled:opacity-50"
                  >
                    {saving ? "Saving…" : "Save draft"}
                  </button>
                  <button
                    onClick={() => persist("passed")}
                    disabled={saving}
                    className="rounded-full bg-[#20a957] px-5 py-2.5 text-sm font-bold text-white transition-all hover:bg-[#1a8a47] disabled:opacity-50"
                  >
                    ✓ Mark passed
                  </button>
                  <button
                    onClick={() => persist("failed")}
                    disabled={saving}
                    className="rounded-full bg-red-600 px-5 py-2.5 text-sm font-bold text-white transition-all hover:bg-red-500 disabled:opacity-50"
                  >
                    ✗ Mark failed
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* ---------------- decision ---------------- */}
      {isPending ? (
        <>
          <div className="mt-4 flex gap-3">
            <button
              onClick={() => setConfirmKind("reject")}
              disabled={acting}
              className="flex-1 rounded-full border border-red-400/40 py-3 font-bold text-red-400 transition-colors hover:bg-red-500/10 disabled:opacity-50"
            >
              Reject
            </button>
            <button
              onClick={() => setConfirmKind("approve")}
              disabled={acting}
              className="flex-1 rounded-full bg-[#20a957] py-3 font-bold text-white transition-all hover:bg-[#1a8a47] disabled:opacity-50"
            >
              {acting ? "Working…" : "✓ Approve Partner"}
            </button>
          </div>
          {!inspectionPassed && (
            <p className="mt-3 text-center text-xs font-semibold text-[#f5b301]">
              ⚠️ No passed inspection on file — approving without one will be
              flagged in the audit log.
            </p>
          )}
          <p className="mt-2 text-center text-xs text-gray-500">
            Approving publishes this car wash to the user app immediately.
          </p>
        </>
      ) : (
        <p className="mt-4 rounded-2xl bg-[#111a14] p-4 text-center text-sm text-gray-400 shadow-sm">
          This application was {app.status}.{" "}
          {app.status === "approved" && !inspectionPassed && (
            <>You can still complete the site inspection above. </>
          )}
          <Link href="/admin/applications" className="font-bold text-[#48d87c]">
            Back to queue
          </Link>
        </p>
      )}

      <ConfirmDialog
        open={confirmKind !== null}
        title={confirmKind === "approve" ? "Approve partner" : "Reject application"}
        body={
          confirmKind === "approve"
            ? `${!inspectionPassed ? "⚠️ No passed inspection on file — this will be flagged in the audit log.\n\n" : ""}Approve ${app.business.carWashName} as a WashSMART partner? They'll appear in the user app immediately.`
            : `Reject ${app.business.carWashName}'s application?`
        }
        confirmLabel={confirmKind === "approve" ? "✓ Approve Partner" : "Reject"}
        danger={confirmKind === "reject"}
        onConfirm={() => {
          const k = confirmKind;
          setConfirmKind(null);
          if (k) decide(k);
        }}
        onCancel={() => setConfirmKind(null)}
      />
    </div>
  );
}

function Section({ h }: { h: string }) {
  return (
    <h2 className="mb-3 mt-6 text-sm font-bold text-gray-400 first:mt-0">
      {h.toUpperCase()}
    </h2>
  );
}

/** Photo thumbnails — handles storage URLs and legacy plain filenames. */
export function PhotoThumbs({ urls }: { urls: string[] }) {
  const isUrl = (s: string) => /^https?:\/\//.test(s);
  if (urls.length === 0) {
    return <p className="text-sm text-gray-400">No photos attached.</p>;
  }
  return (
    <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
      {urls.map((u, i) =>
        isUrl(u) ? (
          <a key={i} href={u} target="_blank" rel="noreferrer">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={u}
              alt={`Photo ${i + 1}`}
              className="h-24 w-full rounded-xl object-cover transition-transform hover:scale-105"
              loading="lazy"
            />
          </a>
        ) : (
          <div
            key={i}
            className="flex h-24 items-center justify-center rounded-xl bg-white/5 px-2 text-center text-xs text-gray-400"
          >
            {u}
          </div>
        )
      )}
    </div>
  );
}

function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <div className="divide-y divide-white/10 rounded-2xl bg-[#0a0f0c]">
      {rows.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-4 px-4 py-2.5 text-sm">
          <span className="text-gray-400">{k}</span>
          <span className="text-right font-semibold">{v}</span>
        </div>
      ))}
    </div>
  );
}
