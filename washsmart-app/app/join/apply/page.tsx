"use client";

/* /join/apply — partner registration wizard.
 * Steps: business → location → operations → services → verification →
 * review → success (ref WS-2026-XXXX, Pending Review).
 */

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Brand,
  Card,
  DAY_HOURS,
  Field,
  Logo,
  PrimaryButton,
  StepDots,
  inputClass,
} from "@/components/ui";
import { submitApplication, type ApplicationInput } from "@/lib/db/store";
import { normalizePhone, isValidPhone, PHONE_ERROR } from "@/lib/phone";
import { deletePhoto, uploadPhoto } from "@/lib/db/photos";
import type { PartnerApplication } from "@/lib/db/types";

const SERVICE_OPTIONS = [
  "Exterior wash",
  "Interior cleaning",
  "Vacuum",
  "Engine wash",
  "Wax/polish",
  "Detailing",
];

/* The 20 Lagos State LGAs — the LGA field is a dropdown of these
 * (Mm, 2026-11-18) so partners pick instead of typing. */
const LAGOS_LGAS = [
  "Agege",
  "Ajeromi-Ifelodun",
  "Alimosho",
  "Amuwo-Odofin",
  "Apapa",
  "Badagry",
  "Epe",
  "Eti-Osa",
  "Ibeju-Lekki",
  "Ifako-Ijaiye",
  "Ikeja",
  "Ikorodu",
  "Kosofe",
  "Lagos Island",
  "Lagos Mainland",
  "Mushin",
  "Ojo",
  "Oshodi-Isolo",
  "Shomolu",
  "Surulere",
];

const STEP_TITLES = [
  "Business Information",
  "Location",
  "Business Operations",
  "Services",
  "Verification",
  "Settlement Bank",
  "Review & Submit",
];

type Draft = ApplicationInput;

const emptyDraft: Draft = {
  business: { carWashName: "", ownerName: "", phone: "", whatsapp: "", email: "" },
  location: { address: "", area: "", lga: "", state: "Lagos", gps: "" },
  operations: {
    openingHours: "",
    openingTime: "",
    closingTime: "",
    washBays: "",
    dailyCapacity: "",
    yearsOperating: "",
    staffCount: "",
  },
  services: [],
  otherService: "",
  agentCode: "",
  cacType: "",
  cacNumber: "",
  bank: { bankCode: "", bankName: "", accountNumber: "", accountName: "", verified: false },
  photos: { business: [], location: [] },
};

const emailOk = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
const digitsOk = (v: string) => isValidPhone(v);
/* m-11: ops fields are optional, but a supplied value must be a whole
 * number >= 0 — negative/non-numeric input blocks inline instead of
 * being silently nulled at submission. */
const opsOk = (v: string) => !v.trim() || /^\d+$/.test(v.trim());
const OPS_ERROR = "Enter a whole number of 0 or more, or leave blank.";

const composeHours = (open: string, close: string) =>
  open && close ? `${open} – ${close}` : "";

function PhotoPicker({
  kind,
  title,
  hint,
  icon,
  urls,
  uploading,
  onFiles,
  onRemove,
}: {
  kind: "business" | "location";
  title: string;
  hint: string;
  icon: string;
  urls: string[];
  uploading: boolean;
  onFiles: (kind: "business" | "location", files: FileList | null) => void;
  onRemove: (kind: "business" | "location", url: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div>
      <p className="mb-2 text-sm font-semibold">{title}</p>
      <p className="mb-3 text-xs text-gray-400">{hint}</p>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={uploading}
        className="block w-full rounded-2xl border-2 border-dashed border-white/20 p-6 text-center hover:border-[#20a957] disabled:opacity-50"
      >
        <div className="text-3xl">{icon}</div>
        <p className="mt-1 text-sm font-semibold text-[#48d87c]">
          {uploading ? "Uploading…" : "Choose photos"}
        </p>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        aria-label={title}
        className="sr-only"
        disabled={uploading}
        onChange={(e) => {
          onFiles(kind, e.target.files);
          e.target.value = "";
        }}
      />
      {urls.length > 0 && (
        <div className="mt-3 grid grid-cols-3 gap-2">
          {urls.map((u) => (
            <div key={u} className="relative overflow-hidden rounded-xl">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={u} alt="Upload" className="h-24 w-full object-cover" />
              <button
                type="button"
                onClick={() => onRemove(kind, u)}
                aria-label="Remove photo"
                className="absolute right-1 top-1 rounded-full bg-black/70 px-2 py-0.5 text-xs font-bold text-white"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ApplyPage() {
  return (
    <Suspense
      fallback={
        <p className="p-10 text-center text-gray-400">
          Loading the application form…
        </p>
      }
    >
      <ApplyWizard />
    </Suspense>
  );
}

function ApplyWizard() {
  const search = useSearchParams();
  // An agent's personal link (?agent=AGT-001) pre-fills their code and
  // locks it, so the referral can never be lost to a typo.
  const agentFromLink = (search.get("agent") ?? "").trim().toUpperCase();
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<Draft>(() => ({
    ...emptyDraft,
    agentCode: agentFromLink,
  }));
  const [touched, setTouched] = useState(false);
  const [done, setDone] = useState<PartnerApplication | null>(null);
  const [uploading, setUploading] = useState<"" | "business" | "location">("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Groups this draft's uploads under one storage prefix.
  const draftId = useRef(
    `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const [locating, setLocating] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  const setBiz = (k: keyof Draft["business"], v: string) =>
    setDraft((d) => ({ ...d, business: { ...d.business, [k]: v } }));
  const setLoc = (k: keyof Draft["location"], v: string) =>
    setDraft((d) => ({ ...d, location: { ...d.location, [k]: v } }));
  const setOps = (k: keyof Draft["operations"], v: string) =>
    setDraft((d) => ({ ...d, operations: { ...d.operations, [k]: v } }));

  // Settlement bank (step 5): bank list + Paystack account resolution.
  const [bankList, setBankList] = useState<{ name: string; code: string }[]>([]);
  const [bankListError, setBankListError] = useState("");
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState("");
  const [bankTestNote, setBankTestNote] = useState("");
  const [bankConfirmed, setBankConfirmed] = useState(false);
  const setBank = (patch: Partial<Draft["bank"]>) =>
    setDraft((d) => ({ ...d, bank: { ...d.bank, ...patch } }));
  // Changing the bank or the number invalidates any earlier resolution.
  const setBankIdentity = (patch: Partial<Draft["bank"]>) => {
    setBank({ ...patch, accountName: "", verified: false });
    setBankConfirmed(false);
    setResolveError("");
    setBankTestNote("");
  };
  // B3: a failed bank-list load must be VISIBLE, retryable, and never
  // a dead end — the bank field falls back to free text and the manual
  // account-name field (below) stays available, so step 5 can always
  // be completed.
  const loadBanks = async () => {
    setBankListError("");
    try {
      const r = await fetch("/api/banks");
      const j = await r.json();
      if (j?.ok && Array.isArray(j.banks) && j.banks.length > 0) {
        setBankList(j.banks);
        // If the applicant already typed a bank name, match it to a
        // list entry so resolution can run.
        setDraft((d) => {
          const match = (j.banks as { name: string; code: string }[]).find(
            (b) => b.name === d.bank.bankName
          );
          return match
            ? { ...d, bank: { ...d.bank, bankCode: match.code } }
            : d;
        });
      } else {
        setBankList([]);
        setBankListError(
          "We couldn't load the bank list. You can type your bank's name below instead — or retry."
        );
      }
    } catch {
      setBankList([]);
      setBankListError(
        "We couldn't load the bank list. You can type your bank's name below instead — or retry."
      );
    }
  };
  useEffect(() => {
    loadBanks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const resolveAccount = async () => {
    setResolving(true);
    setResolveError("");
    setBankTestNote("");
    try {
      const res = await fetch("/api/banks/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountNumber: draft.bank.accountNumber,
          bankCode: draft.bank.bankCode,
        }),
      });
      const j = await res.json();
      if (j?.ok && j.testMode) {
        // W-M1: a test-key resolution returns a Paystack MOCK name.
        // Prefill it for convenience but do NOT mark verified — the
        // server re-resolves at submission and only a live-key
        // resolution counts as verified.
        setBank({ accountName: j.accountName, verified: false });
        setBankConfirmed(false);
        setBankTestNote(
          "Paystack is in test mode right now, so treat this name as a suggestion, not a verification. Check it carefully — your settlements depend on it."
        );
      } else if (j?.ok) {
        setBank({ accountName: j.accountName, verified: true });
        setBankConfirmed(false);
      } else {
        setResolveError(
          j?.error ?? "We could not verify that account. You can enter the account name yourself."
        );
      }
    } catch {
      setResolveError(
        "Account verification is unavailable right now. You can enter the account name yourself."
      );
    } finally {
      setResolving(false);
    }
  };

  // Opening/closing time pickers keep the composed openingHours string in sync.
  const setHours = (which: "openingTime" | "closingTime", v: string) =>
    setDraft((d) => {
      const ops = { ...d.operations, [which]: v };
      return {
        ...d,
        operations: {
          ...ops,
          openingHours: composeHours(ops.openingTime, ops.closingTime),
        },
      };
    });

  const stepValid = (): boolean => {
    const b = draft.business;
    const l = draft.location;
    const o = draft.operations;
    switch (step) {
      case 0:
        return (
          b.carWashName.trim().length > 1 &&
          b.ownerName.trim().length > 1 &&
          digitsOk(b.phone) &&
          (!b.whatsapp.trim() || digitsOk(b.whatsapp)) &&
          emailOk(b.email)
        );
      case 1:
        return (
          l.address.trim().length > 3 &&
          l.area.trim().length > 1 &&
          l.lga.trim().length > 1 &&
          l.state.trim().length > 1
        );
      case 2: {
        const oi = DAY_HOURS.findIndex((h) => h.value === o.openingTime);
        const ci = DAY_HOURS.findIndex((h) => h.value === o.closingTime);
        return (
          oi >= 0 &&
          ci > oi &&
          opsOk(o.washBays) &&
          opsOk(o.dailyCapacity) &&
          opsOk(o.yearsOperating) &&
          opsOk(o.staffCount)
        );
      }
      case 3:
        return draft.services.length > 0 || draft.otherService.trim().length > 1;
      case 4:
        return true; // photos optional in demo
      case 5: {
        const bk = draft.bank;
        return (
          bk.bankName.trim().length > 1 &&
          bk.accountNumber.replace(/\D/g, "").length === 10 &&
          bk.accountName.trim().length > 1 &&
          bankConfirmed
        );
      }
      default:
        return true;
    }
  };

  // Opening-hours picker state for the step-2 Field (error text + red ring).
  const hoursState = (): { error?: string; bad: boolean } => {
    const o = draft.operations;
    const oi = DAY_HOURS.findIndex((h) => h.value === o.openingTime);
    const ci = DAY_HOURS.findIndex((h) => h.value === o.closingTime);
    if (!touched) return { bad: false };
    if (oi < 0 || ci < 0)
      return { error: "Select your opening and closing hours.", bad: true };
    if (ci <= oi)
      return { error: "Closing time must be after opening time.", bad: true };
    return { bad: false };
  };
  const hs = hoursState();

  const next = () => {
    setTouched(true);
    if (!stepValid()) return;
    setTouched(false);
    setStep((s) => Math.min(s + 1, STEP_TITLES.length - 1));
    window.scrollTo({ top: 0 });
  };

  const back = () => {
    setTouched(false);
    setStep((s) => Math.max(s - 1, 0));
    window.scrollTo({ top: 0 });
  };

  // W-M4: real device geolocation only — never fabricate coordinates.
  // On denial/unavailability, say so honestly and leave the field for
  // typed entry (or blank; GPS is optional, the address is what counts).
  const useMyLocation = () => {
    setGpsError(null);
    if (!("geolocation" in navigator)) {
      setGpsError(
        "This device can't share its location. Type the coordinates if you know them, or leave this blank — your address is enough."
      );
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLoc(
          "gps",
          `${pos.coords.latitude.toFixed(6)}, ${pos.coords.longitude.toFixed(6)}`
        );
        setLocating(false);
      },
      () => {
        setLocating(false);
        setGpsError(
          "Location permission was denied, so we couldn't pin your car wash. Allow location access and try again, type the coordinates if you know them, or leave this blank — your address is enough."
        );
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  };

  const onFiles = async (kind: "business" | "location", files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadError(null);
    setUploading(kind);
    try {
      const urls: string[] = [];
      for (const f of Array.from(files)) {
        urls.push(await uploadPhoto(f, `applications/${draftId.current}`));
      }
      setDraft((d) => ({
        ...d,
        photos: { ...d.photos, [kind]: [...d.photos[kind], ...urls] },
      }));
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : "Upload failed.");
    } finally {
      setUploading("");
    }
  };

  const removePhoto = (kind: "business" | "location", url: string) => {
    setDraft((d) => ({
      ...d,
      photos: { ...d.photos, [kind]: d.photos[kind].filter((u) => u !== url) },
    }));
    deletePhoto(url).catch(() => {});
  };

  // m-10: explicit Terms acceptance, unchecked by default; submission
  // is blocked until the applicant ticks it on the review step.
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  const submit = async () => {
    if (submitting || !termsAccepted) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      const app = await submitApplication({
        ...draft,
        termsAccepted,
        business: {
          ...draft.business,
          phone: normalizePhone(draft.business.phone) ?? draft.business.phone.trim(),
          whatsapp: draft.business.whatsapp.trim()
            ? normalizePhone(draft.business.whatsapp) ?? draft.business.whatsapp.trim()
            : "",
        },
      });
      setDone(app);
      window.scrollTo({ top: 0 });
    } catch (err: any) {
      const message =
        err?.message || "Could not submit your application. Please try again.";
      setSubmitError(message);
      // An unrecognised agent code is rejected by the server (A-M2) —
      // take the applicant back to the field so they can fix it.
      if (/agent code/i.test(message)) setStep(0);
      window.scrollTo({ top: 0 });
    } finally {
      setSubmitting(false);
    }
  };

  const toggleService = (s: string) =>
    setDraft((d) => ({
      ...d,
      services: d.services.includes(s)
        ? d.services.filter((x) => x !== s)
        : [...d.services, s],
    }));

  return (
    <main className="min-h-screen bg-[#0a0f0c] text-[#e9f2ec]">
      <header className="border-b bg-[#111a14] px-5 py-4">
        <div className="mx-auto flex max-w-7xl items-center justify-between">
          <Link href="/" className="flex items-center gap-2">
            <Logo />
            <Brand />
          </Link>
          <span className="text-sm font-semibold text-gray-400">
            Partner Application
          </span>
        </div>
      </header>

      <section className="mx-auto max-w-2xl px-5 py-8">
        {done ? (
          <SuccessScreen app={done} />
        ) : (
          <>
            <Link
              href="/join"
              className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
            >
              ← Back
            </Link>
            <p className="text-sm font-semibold text-[#48d87c]">
              STEP {step + 1} OF {STEP_TITLES.length}
            </p>
            <h1 className="mt-1 text-3xl font-bold">{STEP_TITLES[step]}</h1>
            <div className="mt-4">
              <StepDots current={step + 1} total={STEP_TITLES.length} />
            </div>

            <Card className="mt-6">
              {step === 0 && (
                <div className="space-y-4">
                  <Field
                    label="Car wash name"
                    required
                    error={
                      touched && draft.business.carWashName.trim().length <= 1
                        ? "Please enter your car wash name."
                        : undefined
                    }
                  >
                    <input
                      value={draft.business.carWashName}
                      onChange={(e) => setBiz("carWashName", e.target.value)}
                      placeholder="e.g. Crystal Shine Auto Wash"
                      className={inputClass(
                        touched && draft.business.carWashName.trim().length <= 1
                      )}
                    />
                  </Field>
                  <Field
                    label="Owner / manager name"
                    required
                    error={
                      touched && draft.business.ownerName.trim().length <= 1
                        ? "Please enter the owner or manager name."
                        : undefined
                    }
                  >
                    <input
                      value={draft.business.ownerName}
                      onChange={(e) => setBiz("ownerName", e.target.value)}
                      placeholder="e.g. Chidi Obi"
                      autoComplete="name"
                      className={inputClass(
                        touched && draft.business.ownerName.trim().length <= 1
                      )}
                    />
                  </Field>
                  <Field
                    label="Phone number"
                    required
                    error={
                      touched && !digitsOk(draft.business.phone)
                        ? PHONE_ERROR
                        : undefined
                    }
                  >
                    <input
                      value={draft.business.phone}
                      onChange={(e) => setBiz("phone", e.target.value)}
                      placeholder="e.g. 0805 678 9012"
                      inputMode="tel"
                      autoComplete="tel"
                      className={inputClass(touched && !digitsOk(draft.business.phone))}
                    />
                  </Field>
                  <Field
                    label="WhatsApp number"
                    hint="If different from phone above"
                    error={
                      touched &&
                      draft.business.whatsapp.trim() &&
                      !digitsOk(draft.business.whatsapp)
                        ? PHONE_ERROR
                        : undefined
                    }
                  >
                    <input
                      value={draft.business.whatsapp}
                      onChange={(e) => setBiz("whatsapp", e.target.value)}
                      placeholder="e.g. 0805 678 9012"
                      inputMode="tel"
                      className={inputClass(
                        touched &&
                          !!draft.business.whatsapp.trim() &&
                          !digitsOk(draft.business.whatsapp)
                      )}
                    />
                  </Field>
                  <Field
                    label="Email address"
                    required
                    error={
                      touched && !emailOk(draft.business.email)
                        ? "Please enter a valid email address."
                        : undefined
                    }
                  >
                    <input
                      value={draft.business.email}
                      onChange={(e) => setBiz("email", e.target.value)}
                      placeholder="e.g. info@crystalshine.ng"
                      inputMode="email"
                      autoComplete="email"
                      className={inputClass(touched && !emailOk(draft.business.email))}
                    />
                  </Field>
                  {agentFromLink ? (
                    <Field
                      label="Agent code"
                      hint={`Added automatically from your agent's link — agent ${agentFromLink} gets credit for this application.`}
                    >
                      <input
                        value={agentFromLink}
                        readOnly
                        className={`${inputClass(false)} opacity-70`}
                      />
                    </Field>
                  ) : (
                    <Field
                      label="Agent code"
                      hint="Optional — if a WashSMART field agent referred you, enter the code they gave you."
                    >
                      <input
                        value={draft.agentCode}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            // A-M2: normalise as typed — codes are
                            // issued upper-case with no spaces, and a
                            // hand-typed variant must not silently
                            // lose the agent's attribution.
                            agentCode: e.target.value
                              .toUpperCase()
                              .replace(/\s/g, ""),
                          }))
                        }
                        placeholder="e.g. AGT-042"
                        autoComplete="off"
                        className={inputClass(false)}
                      />
                    </Field>
                  )}
                  <Field
                    label="CAC registration"
                    hint="Optional — registered businesses get a Verified Business badge in the WashSMART app."
                  >
                    <select
                      value={draft.cacType}
                      onChange={(e) =>
                        setDraft((d) => ({ ...d, cacType: e.target.value }))
                      }
                      className={inputClass(false)}
                    >
                      <option value="">Not registered yet</option>
                      <option value="BN">Business Name (BN)</option>
                      <option value="RC">Limited Company (RC)</option>
                    </select>
                  </Field>
                  {draft.cacType && (
                    <Field
                      label={
                        draft.cacType === "BN" ? "BN number" : "RC number"
                      }
                      hint="Your CAC registration number, e.g. BN 1234567 or RC 1234567."
                    >
                      <input
                        value={draft.cacNumber}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            cacNumber: e.target.value,
                          }))
                        }
                        placeholder="e.g. 1234567"
                        autoComplete="off"
                        className={inputClass(false)}
                      />
                    </Field>
                  )}
                </div>
              )}

              {step === 1 && (
                <div className="space-y-4">
                  <Field
                    label="Street address"
                    required
                    error={
                      touched && draft.location.address.trim().length <= 3
                        ? "Please enter the street address."
                        : undefined
                    }
                  >
                    <input
                      value={draft.location.address}
                      onChange={(e) => setLoc("address", e.target.value)}
                      placeholder="e.g. 30 Herbert Macaulay Way"
                      className={inputClass(
                        touched && draft.location.address.trim().length <= 3
                      )}
                    />
                  </Field>
                  <div className="grid grid-cols-2 gap-4">
                    <Field
                      label="Area"
                      required
                      error={
                        touched && draft.location.area.trim().length <= 1
                          ? "Required."
                          : undefined
                      }
                    >
                      <input
                        value={draft.location.area}
                        onChange={(e) => setLoc("area", e.target.value)}
                        placeholder="e.g. Yaba"
                        className={inputClass(
                          touched && draft.location.area.trim().length <= 1
                        )}
                      />
                    </Field>
                    <Field
                      label="LGA"
                      required
                      error={
                        touched && draft.location.lga.trim().length <= 1
                          ? "Required."
                          : undefined
                      }
                    >
                      <select
                        value={draft.location.lga}
                        onChange={(e) => setLoc("lga", e.target.value)}
                        className={inputClass(
                          touched && draft.location.lga.trim().length <= 1
                        )}
                      >
                        <option value="">Select LGA…</option>
                        {LAGOS_LGAS.map((lga) => (
                          <option key={lga} value={lga}>
                            {lga}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  <Field
                    label="State"
                    required
                    error={
                      touched && draft.location.state.trim().length <= 1
                        ? "Required."
                        : undefined
                    }
                  >
                    <input
                      value={draft.location.state}
                      onChange={(e) => setLoc("state", e.target.value)}
                      className={inputClass(
                        touched && draft.location.state.trim().length <= 1
                      )}
                    />
                  </Field>
                  <Field
                    label="Map location / GPS"
                    hint="Stand at your car wash and tap Pin so subscribers can find you"
                  >
                    <div className="flex gap-2">
                      <input
                        value={draft.location.gps}
                        onChange={(e) => setLoc("gps", e.target.value)}
                        placeholder="lat, lng"
                        className={inputClass(false)}
                      />
                      <button
                        onClick={useMyLocation}
                        disabled={locating}
                        className="shrink-0 rounded-xl border border-[#20a957] px-4 text-sm font-bold text-[#48d87c] disabled:opacity-50"
                      >
                        {locating ? "Locating…" : "📍 Pin"}
                      </button>
                    </div>
                    {gpsError && (
                      <p className="mt-2 text-xs font-semibold text-amber-300">
                        {gpsError}
                      </p>
                    )}
                  </Field>
                  <div className="flex h-40 items-center justify-center rounded-2xl bg-[#20a957]/15">
                    <div className="text-center">
                      <div className="text-4xl">🗺️</div>
                      <p className="mt-1 text-sm font-semibold text-gray-300">
                        {draft.location.gps
                          ? `Pinned: ${draft.location.gps}`
                          : "No pin yet — optional"}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {step === 2 && (
                <div className="space-y-4">
                  <Field label="Opening hours" required error={hs.error}>
                    <div className="grid grid-cols-2 gap-4">
                      <select
                        aria-label="Opening time"
                        value={draft.operations.openingTime}
                        onChange={(e) => setHours("openingTime", e.target.value)}
                        className={inputClass(hs.bad)}
                      >
                        <option value="">Opening…</option>
                        {DAY_HOURS.map((h) => (
                          <option key={h.value} value={h.value}>
                            {h.label}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Closing time"
                        value={draft.operations.closingTime}
                        onChange={(e) => setHours("closingTime", e.target.value)}
                        className={inputClass(hs.bad)}
                      >
                        <option value="">Closing…</option>
                        {DAY_HOURS.map((h) => (
                          <option key={h.value} value={h.value}>
                            {h.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </Field>
                  <div className="grid grid-cols-2 gap-4">
                    <Field
                      label="Number of wash bays"
                      error={
                        touched && !opsOk(draft.operations.washBays)
                          ? OPS_ERROR
                          : undefined
                      }
                    >
                      <input
                        value={draft.operations.washBays}
                        onChange={(e) => setOps("washBays", e.target.value)}
                        placeholder="e.g. 3"
                        inputMode="numeric"
                        className={inputClass(
                          touched && !opsOk(draft.operations.washBays)
                        )}
                      />
                    </Field>
                    <Field
                      label="Daily capacity (cars)"
                      error={
                        touched && !opsOk(draft.operations.dailyCapacity)
                          ? OPS_ERROR
                          : undefined
                      }
                    >
                      <input
                        value={draft.operations.dailyCapacity}
                        onChange={(e) => setOps("dailyCapacity", e.target.value)}
                        placeholder="e.g. 40"
                        inputMode="numeric"
                        className={inputClass(
                          touched && !opsOk(draft.operations.dailyCapacity)
                        )}
                      />
                    </Field>
                    <Field
                      label="Years operating"
                      error={
                        touched && !opsOk(draft.operations.yearsOperating)
                          ? OPS_ERROR
                          : undefined
                      }
                    >
                      <input
                        value={draft.operations.yearsOperating}
                        onChange={(e) => setOps("yearsOperating", e.target.value)}
                        placeholder="e.g. 2"
                        inputMode="numeric"
                        className={inputClass(
                          touched && !opsOk(draft.operations.yearsOperating)
                        )}
                      />
                    </Field>
                    <Field
                      label="Staff count"
                      error={
                        touched && !opsOk(draft.operations.staffCount)
                          ? OPS_ERROR
                          : undefined
                      }
                    >
                      <input
                        value={draft.operations.staffCount}
                        onChange={(e) => setOps("staffCount", e.target.value)}
                        placeholder="e.g. 6"
                        inputMode="numeric"
                        className={inputClass(
                          touched && !opsOk(draft.operations.staffCount)
                        )}
                      />
                    </Field>
                  </div>
                </div>
              )}

              {step === 3 && (
                <div>
                  <p className="mb-3 text-sm font-semibold">
                    Which services do you offer?{" "}
                    <span className="text-red-400">*</span>
                  </p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {SERVICE_OPTIONS.map((s) => (
                      <label
                        key={s}
                        className={`flex cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 text-sm font-semibold ${
                          draft.services.includes(s)
                            ? "border-[#20a957] bg-[#20a957]/10 text-[#48d87c]"
                            : "border-white/10"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={draft.services.includes(s)}
                          onChange={() => toggleService(s)}
                          className="h-4 w-4 accent-[#20a957]"
                        />
                        {s}
                      </label>
                    ))}
                  </div>
                  <div className="mt-4">
                    <Field label="Other services">
                      <input
                        value={draft.otherService}
                        onChange={(e) =>
                          setDraft((d) => ({ ...d, otherService: e.target.value }))
                        }
                        placeholder="e.g. Ceramic coating"
                        className={inputClass(false)}
                      />
                    </Field>
                  </div>
                  {touched &&
                    draft.services.length === 0 &&
                    draft.otherService.trim().length <= 1 && (
                      <p className="mt-2 text-xs text-red-400">
                        Please select at least one service.
                      </p>
                    )}
                </div>
              )}

              {step === 4 && (
                <div className="space-y-6">
                  <PhotoPicker
                    kind="business"
                    title="Business photos"
                    hint="Shopfront, wash bays, equipment — helps us verify your business."
                    icon="📷"
                    urls={draft.photos.business}
                    uploading={uploading === "business"}
                    onFiles={onFiles}
                    onRemove={removePhoto}
                  />
                  <PhotoPicker
                    kind="location"
                    title="Location photos"
                    hint="Street view / landmark nearby."
                    icon="🏢"
                    urls={draft.photos.location}
                    uploading={uploading === "location"}
                    onFiles={onFiles}
                    onRemove={removePhoto}
                  />
                  {uploadError && (
                    <p className="text-sm font-semibold text-red-400">{uploadError}</p>
                  )}
                </div>
              )}

              {step === 5 && (
                <div className="space-y-4">
                  <p className="text-sm text-gray-400">
                    Where we pay your settlements. WashSMART pays partners
                    twice a month by bank transfer, after washes are
                    verified — never per wash. Use the account for this
                    business.
                  </p>
                  <Field
                    label="Bank"
                    required
                    error={
                      touched && draft.bank.bankName.trim().length <= 1
                        ? "Please choose your bank."
                        : undefined
                    }
                  >
                    {bankList.length > 0 ? (
                      <select
                        value={draft.bank.bankCode}
                        onChange={(e) => {
                          const b = bankList.find((x) => x.code === e.target.value);
                          setBankIdentity({
                            bankCode: e.target.value,
                            bankName: b?.name ?? "",
                          });
                        }}
                        className={inputClass(
                          touched && draft.bank.bankName.trim().length <= 1
                        )}
                      >
                        <option value="">Choose your bank…</option>
                        {bankList.map((b) => (
                          <option key={b.code} value={b.code}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={draft.bank.bankName}
                        onChange={(e) =>
                          setBankIdentity({ bankName: e.target.value, bankCode: "" })
                        }
                        placeholder="e.g. Moniepoint MFB"
                        className={inputClass(
                          touched && draft.bank.bankName.trim().length <= 1
                        )}
                      />
                    )}
                  </Field>
                  {bankListError && (
                    <div className="rounded-2xl bg-amber-500/10 px-5 py-4">
                      <p className="text-sm font-semibold text-amber-300">
                        {bankListError}
                      </p>
                      <button
                        type="button"
                        onClick={loadBanks}
                        className="mt-2 rounded-full bg-white/10 px-4 py-2 text-xs font-bold text-white"
                      >
                        Retry loading banks
                      </button>
                    </div>
                  )}
                  <Field
                    label="Account number"
                    required
                    error={
                      touched &&
                      draft.bank.accountNumber.replace(/\D/g, "").length !== 10
                        ? "Enter the 10-digit account number."
                        : undefined
                    }
                  >
                    <input
                      value={draft.bank.accountNumber}
                      onChange={(e) =>
                        setBankIdentity({
                          accountNumber: e.target.value.replace(/\D/g, "").slice(0, 10),
                        })
                      }
                      placeholder="10-digit account number"
                      inputMode="numeric"
                      autoComplete="off"
                      className={inputClass(
                        touched &&
                          draft.bank.accountNumber.replace(/\D/g, "").length !== 10
                      )}
                    />
                  </Field>

                  {draft.bank.bankCode &&
                    draft.bank.accountNumber.length === 10 &&
                    !draft.bank.verified && (
                      <button
                        type="button"
                        onClick={resolveAccount}
                        disabled={resolving}
                        className="rounded-xl bg-[#20a957] px-6 py-3 font-bold text-white disabled:opacity-50"
                      >
                        {resolving ? "Verifying…" : "Verify account"}
                      </button>
                    )}

                  {resolveError && (
                    <p className="text-sm font-semibold text-red-400">{resolveError}</p>
                  )}

                  {draft.bank.verified && draft.bank.accountName && (
                    <div className="rounded-2xl bg-[#20a957]/10 px-5 py-4">
                      <p className="text-xs uppercase text-gray-400">Account name</p>
                      <p className="mt-1 font-bold text-[#48d87c]">
                        ✓ {draft.bank.accountName}
                      </p>
                      <p className="mt-1 text-xs text-gray-400">
                        This is the name on the account at {draft.bank.bankName}.
                      </p>
                    </div>
                  )}

                  {bankTestNote && (
                    <p className="text-sm font-semibold text-amber-300">{bankTestNote}</p>
                  )}

                  {/* B3: the manual name field is available whenever the
                      account is unverified and a bank + 10-digit number
                      are present — never gated on a resolve attempt, so
                      a failed bank list or failed resolution can never
                      dead-end this step. */}
                  {!draft.bank.verified &&
                    draft.bank.bankName.trim().length > 1 &&
                    draft.bank.accountNumber.length === 10 && (
                    <Field label="Account name" required>
                      <input
                        value={draft.bank.accountName}
                        onChange={(e) =>
                          setBank({ accountName: e.target.value, verified: false })
                        }
                        placeholder="Name on the account"
                        autoComplete="off"
                        className={inputClass(false)}
                      />
                    </Field>
                  )}

                  {draft.bank.accountName.trim().length > 1 && (
                    <label className="flex cursor-pointer items-start gap-3 rounded-2xl bg-[#0a0f0c] px-5 py-4 text-sm">
                      <input
                        type="checkbox"
                        checked={bankConfirmed}
                        onChange={(e) => setBankConfirmed(e.target.checked)}
                        className="mt-0.5 h-5 w-5 shrink-0 accent-[#20a957]"
                      />
                      <span>
                        I confirm this is the account where my WashSMART
                        settlements should be paid.
                        {touched && !bankConfirmed && (
                          <span className="mt-1 block font-semibold text-red-400">
                            Please confirm the account to continue.
                          </span>
                        )}
                      </span>
                    </label>
                  )}
                </div>
              )}

              {step === 6 && (
                <>
                  {submitError && (
                    <p className="mb-4 rounded-2xl bg-red-500/10 px-5 py-4 text-sm font-semibold text-red-300">
                      {submitError}
                    </p>
                  )}
                  <ReviewScreen
                    draft={draft}
                    submitting={submitting}
                    termsAccepted={termsAccepted}
                    onTermsAccepted={setTermsAccepted}
                    onSubmit={submit}
                    onEdit={() => { setStep(5); window.scrollTo({ top: 0 }); }}
                  />
                </>
              )}

              {step < 6 && (
                <div className="mt-8 flex gap-3">
                  {step > 0 && (
                    <button
                      onClick={back}
                      className="rounded-xl border border-white/10 px-6 py-3 font-bold text-gray-400"
                    >
                      Back
                    </button>
                  )}
                  <PrimaryButton onClick={next} className="flex-1">
                    Continue →
                  </PrimaryButton>
                </div>
              )}
            </Card>
          </>
        )}
      </section>
    </main>
  );
}

function ReviewScreen({
  draft,
  submitting,
  termsAccepted,
  onTermsAccepted,
  onSubmit,
  onEdit,
}: {
  draft: Draft;
  submitting: boolean;
  termsAccepted: boolean;
  onTermsAccepted: (v: boolean) => void;
  onSubmit: () => void;
  onEdit: () => void;
}) {
  const rows: [string, string][] = [
    ["Car wash", draft.business.carWashName],
    ["Owner / manager", draft.business.ownerName],
    ["Phone", draft.business.phone],
    ["WhatsApp", draft.business.whatsapp || "—"],
    ["Email", draft.business.email],
    ["Agent code", draft.agentCode.trim() || "—"],
    [
      "CAC registration",
      draft.cacNumber.trim()
        ? `${draft.cacType} ${draft.cacNumber.trim()}`
        : "Not registered",
    ],
    ["Address", `${draft.location.address}, ${draft.location.area}`],
    ["LGA / State", `${draft.location.lga}, ${draft.location.state}`],
    ["GPS", draft.location.gps || "—"],
    ["Opening hours", draft.operations.openingHours],
    [
      "Operations",
      `${draft.operations.washBays || "—"} bays · ${
        draft.operations.dailyCapacity || "—"
      } cars/day · ${draft.operations.yearsOperating || "—"} yrs · ${
        draft.operations.staffCount || "—"
      } staff`,
    ],
    [
      "Services",
      [...draft.services, draft.otherService].filter(Boolean).join(", ") ||
        "—",
    ],
    [
      "Photos",
      `${draft.photos.business.length + draft.photos.location.length} attached`,
    ],
    [
      "Settlement bank",
      draft.bank.bankName
        ? `${draft.bank.bankName} · ${draft.bank.accountNumber} · ${draft.bank.accountName}${draft.bank.verified ? " (verified)" : ""}`
        : "—",
    ],
  ];
  return (
    <div>
      <p className="mb-4 text-sm text-gray-400">
        Please review your application before submitting.
      </p>
      <div className="divide-y divide-white/10 rounded-2xl bg-[#0a0f0c]">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 px-4 py-2.5 text-sm">
            <span className="text-gray-400">{k}</span>
            <span className="text-right font-semibold">{v}</span>
          </div>
        ))}
      </div>
      {/* m-10: explicit, unchecked-by-default Terms acceptance. The
          submit button stays disabled until this is ticked, and the
          acceptance stamp is recorded from this action. */}
      <label className="mt-6 flex cursor-pointer items-start gap-3 rounded-2xl bg-[#0a0f0c] px-5 py-4 text-sm">
        <input
          type="checkbox"
          checked={termsAccepted}
          onChange={(e) => onTermsAccepted(e.target.checked)}
          className="mt-0.5 h-5 w-5 shrink-0 accent-[#20a957]"
        />
        <span>
          I have read and agree to the{" "}
          <Link
            href="/terms#partner-terms"
            className="font-semibold text-[#48d87c] underline"
            onClick={(e) => e.stopPropagation()}
          >
            WashSMART partner terms
          </Link>
          .
          {!termsAccepted && (
            <span className="mt-1 block text-xs text-gray-400">
              Please tick this box to submit your application.
            </span>
          )}
        </span>
      </label>
      <div className="mt-8 flex gap-3">
        <button
          onClick={onEdit}
          disabled={submitting}
          className="rounded-xl border border-white/10 px-6 py-3 font-bold text-gray-400 disabled:opacity-50"
        >
          ← Edit
        </button>
        <PrimaryButton
          onClick={onSubmit}
          disabled={submitting || !termsAccepted}
          className="flex-1"
        >
          {submitting ? "Submitting…" : "Submit Application"}
        </PrimaryButton>
      </div>
    </div>
  );
}

function SuccessScreen({ app }: { app: PartnerApplication }) {
  return (
    <Card className="bg-[#063c28] text-center text-white">
      <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-[#2ed06a] text-4xl">
        ✓
      </div>
      <h1 className="mt-5 text-3xl font-bold">Application received!</h1>
      <p className="mt-3 text-white/70">
        Thanks, {app.business.ownerName}. Our team will review{" "}
        <span className="font-bold text-white">
          {app.business.carWashName}
        </span>{" "}
        within 48 hours.
      </p>
      <div className="mx-auto mt-6 max-w-sm rounded-2xl bg-[#111a14]/10 p-5">
        <p className="text-xs font-semibold text-white/60">
          APPLICATION REFERENCE
        </p>
        <p className="mt-1 font-mono text-2xl font-bold text-[#65e28e]">
          {app.ref}
        </p>
        <p className="mt-2 inline-block rounded-full bg-amber-400/20 px-3 py-1 text-xs font-bold text-amber-300">
          ● PENDING REVIEW
        </p>
      </div>
      <p className="mt-5 text-sm text-white/60">
        Keep this reference — you'll need it to check your application status.
      </p>
      <div className="mt-8 flex flex-col gap-3 sm:flex-row">
        <Link
          href="/"
          className="flex-1 rounded-xl bg-white py-3 text-center font-bold text-[#063c28]"
        >
          Back to Home
        </Link>
        <Link
          href="/partner"
          className="flex-1 rounded-xl border border-white/40 py-3 text-center font-bold"
        >
          Partner Login
        </Link>
      </div>
    </Card>
  );
}
