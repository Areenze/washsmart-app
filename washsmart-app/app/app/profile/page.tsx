"use client";

/* /app/profile — name/phone + vehicles + account settings. */

import { useEffect, useState } from "react";
import Link from "next/link";
import ReferralCard from "@/components/referral-card";
import {
  Card,
  Field,
  PrimaryButton,
  SectionTitle,
  inputClass,
} from "@/components/ui";
import {
  fmtDate,
  getMyCarLimit,
  getMySubscription,
  getProfile,
  getVehicles,
  getVehicleSwapStatus,
  isCategoryPricingActive,
  isIntegrityLocksActive,
  saveProfile,
  saveVehicles,
  type VehicleSwapStatus,
} from "@/lib/db/store";
import { categoryTopup } from "@/lib/category-pricing";
import { payViaIntent } from "@/lib/paystack-client";
import { getSupabase } from "@/lib/db/supabase";
import { normalizePhone, isValidPhone, PHONE_ERROR } from "@/lib/phone";
import type { Profile, Subscription, Vehicle } from "@/lib/db/types";
import {
  classifyVehicleLabel,
  VEHICLE_CLASSES,
  VEHICLE_CLASS_LABEL,
  VEHICLE_CLASS_RANK,
  VEHICLE_CLASS_SHORT,
  type VehicleClass,
} from "@/lib/vehicle-class";

export default function ProfilePage() {
  const [profile, setProfile] = useState<Profile>({ name: "", email: "", phone: "" });
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [saved, setSaved] = useState(false);
  const [newVehicle, setNewVehicle] = useState({ label: "", plate: "", color: "" });
  // null = use the auto-detected class for the typed label.
  const [newVehicleClass, setNewVehicleClass] = useState<VehicleClass | null>(null);
  const [touched, setTouched] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [originalPhone, setOriginalPhone] = useState("");
  const [authEmail, setAuthEmail] = useState("");
  const [emailVerified, setEmailVerified] = useState<boolean | null>(null);
  const [emailNote, setEmailNote] = useState<string | null>(null);
  const [carLimit, setCarLimit] = useState(4);
  const [swapStatus, setSwapStatus] = useState<VehicleSwapStatus | null>(null);
  const [vehicleError, setVehicleError] = useState<string | null>(null);
  // m-3: a failed load must not masquerade as blank defaults / no vehicles.
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Category pricing (migration_055).
  const [categoryActive, setCategoryActive] = useState(false);
  // Integrity locks (migration_058): raise-only category chips +
  // plan car-cap coverage state. Hidden until the migration runs.
  const [locksActive, setLocksActive] = useState(false);
  const [topupBusy, setTopupBusy] = useState<string | null>(null);
  const classOptions: VehicleClass[] = categoryActive
    ? [...VEHICLE_CLASSES]
    : ["saloon", "suv"];

  useEffect(() => {
    (async () => {
      setLoadError(false);
      try {
        const p = (await getProfile()) ?? { name: "", email: "", phone: "" };
        setProfile(p);
        setOriginalPhone(normalizePhone(p.phone) ?? p.phone);
        setVehicles(await getVehicles());
        setSubscription(await getMySubscription());
      } catch {
        setLoadError(true);
      }
      setCategoryActive(await isCategoryPricingActive().catch(() => false));
      setLocksActive(await isIntegrityLocksActive().catch(() => false));
      setCarLimit(await getMyCarLimit().catch(() => 4));
      setSwapStatus(await getVehicleSwapStatus().catch(() => null));
      // Error-aware admin check: a failed check keeps the previous value so
      // a network blip never hides the admin entry point.
      try {
        const { data, error } = await getSupabase().rpc("is_admin");
        if (!error) setShowAdmin(data === true);
      } catch {
        /* keep previous */
      }
      // Email verification state lives on the auth user (email_confirmed_at),
      // not on the profile row — the phone badge below reads phone_verified.
      try {
        const { data } = await getSupabase().auth.getUser();
        if (data.user) {
          setAuthEmail(data.user.email ?? "");
          setEmailVerified(!!data.user.email_confirmed_at);
        }
      } catch {
        /* keep previous */
      }
    })();
  }, [loadAttempt]);

  const resendEmailVerification = async () => {
    if (!authEmail) return;
    setEmailNote(null);
    const { error } = await getSupabase().auth.resend({
      type: "signup",
      email: authEmail,
    });
    setEmailNote(
      error
        ? "Could not send the email just now. Please try again."
        : "Verification email sent — please check your inbox."
    );
  };

  const nameOk = profile.name.trim().length > 1;
  const phoneOk = isValidPhone(profile.phone);
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email.trim());

  const save = async () => {
    setTouched(true);
    if (!nameOk || !phoneOk || !emailOk) return;
    const newPhone = normalizePhone(profile.phone) ?? profile.phone.trim();
    // A changed number loses its verification.
    const phoneChanged = newPhone !== originalPhone;
    await saveProfile({
      name: profile.name.trim(),
      email: profile.email.trim(),
      phone: newPhone,
      area: profile.area?.trim() || undefined,
      phone_verified: phoneChanged ? false : profile.phone_verified,
    });
    setOriginalPhone(newPhone);
    setProfile((p) => ({ ...p, phone: newPhone, phone_verified: phoneChanged ? false : p.phone_verified }));
    setSaved(true);
    window.setTimeout(() => setSaved(false), 2500);
  };

  // m-4: the first/only car must carry a plate (onboarding enforces this;
  // Profile used to bypass it, and plate-less cars skip uniqueness checks).
  const firstCarNeedsPlate =
    vehicles.length === 0 && newVehicle.plate.trim().length === 0;

  const addVehicle = async () => {
    if (newVehicle.label.trim().length < 2) return;
    if (firstCarNeedsPlate) {
      setVehicleError("Please add the plate number for your first car.");
      return;
    }
    const v: Vehicle = {
      id: `v-${Date.now().toString(36)}`,
      label: newVehicle.label.trim(),
      plate: newVehicle.plate.trim().toUpperCase(),
      color: newVehicle.color.trim(),
      bodyClass: newVehicleClass ?? classifyVehicleLabel(newVehicle.label),
    };
    const next = [...vehicles, v];
    setVehicleError(null);
    try {
      await saveVehicles(next);
      setVehicles(await getVehicles().catch(() => next));
      setNewVehicle({ label: "", plate: "", color: "" });
      setNewVehicleClass(null);
    } catch (e) {
      setVehicleError(
        e instanceof Error ? e.message : "Could not save that vehicle."
      );
    }
  };

  const setVehicleClass = async (id: string, bodyClass: VehicleClass) => {
    const next = vehicles.map((v) => (v.id === id ? { ...v, bodyClass } : v));
    setVehicleError(null);
    try {
      await saveVehicles(next);
      setVehicles(await getVehicles().catch(() => next));
    } catch (e) {
      setVehicleError(
        e instanceof Error ? e.message : "Could not update that vehicle."
      );
    }
  };

  const removeVehicle = async (id: string) => {
    const next = vehicles.filter((v) => v.id !== id);
    setVehicleError(null);
    try {
      await saveVehicles(next);
      setVehicles(await getVehicles().catch(() => next));
    } catch (e) {
      setVehicleError(
        e instanceof Error ? e.message : "Could not remove that vehicle."
      );
    }
  };

  // Mid-cycle category top-up: pay the per-wash difference × credits
  // remaining and the pending car washes immediately. Waiting for
  // renewal activates it free at the repriced plan instead.
  const activateVehicle = async (v: Vehicle) => {
    setVehicleError(null);
    setTopupBusy(v.id);
    try {
      await payViaIntent(
        { purpose: "category_topup", vehicleId: v.id },
        profile.email,
        profile.name
      );
      setVehicles(await getVehicles());
      setSubscription(await getMySubscription());
    } catch (e) {
      setVehicleError(
        e instanceof Error ? e.message : "Could not activate that vehicle."
      );
    } finally {
      setTopupBusy(null);
    }
  };

  return (
    <section className="mx-auto max-w-3xl px-5 py-8">
      <Link
        href="/app"
        className="mb-5 inline-block text-sm font-semibold text-[#48d87c]"
      >
        ← Back
      </Link>
      <SectionTitle>Profile</SectionTitle>

      {loadError && (
        <div className="mb-6 rounded-3xl border border-red-400/40 bg-red-500/10 p-5">
          <p className="text-sm font-semibold text-red-400">
            Couldn&apos;t load your profile just now — what&apos;s shown below
            may be incomplete.
          </p>
          <button
            onClick={() => setLoadAttempt((a) => a + 1)}
            className="mt-3 rounded-full border border-white/10 px-5 py-2 text-sm font-bold text-gray-300 transition-all duration-200 hover:border-white/25"
          >
            Try again
          </button>
        </div>
      )}

      {showAdmin && (
        <Link
          href="/admin"
          className="mb-6 flex items-center justify-between rounded-3xl border border-[#f5b942]/30 bg-[#f5b942]/10 p-5 transition-colors hover:bg-[#f5b942]/15"
        >
          <div>
            <p className="flex items-center gap-2 font-bold text-[#f5b942]">
              Admin dashboard
              <span className="rounded-md bg-[#f5b942]/20 px-1.5 py-0.5 text-[10px] font-bold tracking-[0.12em]">
                ADMIN
              </span>
            </p>
            <p className="mt-1 text-sm text-gray-400">
              Subscribers, partners, settlements, reports…
            </p>
          </div>
          <span className="text-2xl text-[#f5b942]">→</span>
        </Link>
      )}

      <Card>
        <h2 className="text-lg font-bold">Account details</h2>
        <div className="mt-4 space-y-4">
          <Field
            label="Full name"
            required
            error={touched && !nameOk ? "Please enter your name." : undefined}
          >
            <input
              value={profile.name}
              onChange={(e) => setProfile({ ...profile, name: e.target.value })}
              autoComplete="name"
              className={inputClass(touched && !nameOk)}
            />
          </Field>
          <Field label="Email address" required>
            {/* Read-only (P-M6): this is the sign-in email. Editing it here
                used to desync profiles.email from the Auth email and break
                phone login + password reset. Changes go through Support
                until a verified email-change flow exists. */}
            <input
              value={profile.email}
              readOnly
              inputMode="email"
              autoComplete="email"
              className={`${inputClass(false)} opacity-70`}
            />
            <p className="mt-1 text-xs text-gray-500">
              This is your sign-in email. To change it, contact Support.
            </p>
            {emailVerified &&
            authEmail &&
            profile.email.trim().toLowerCase() === authEmail.toLowerCase() ? (
              <p className="mt-1 text-xs font-semibold text-[#48d87c]">✓ Verified</p>
            ) : emailVerified === false ? (
              <button
                type="button"
                onClick={resendEmailVerification}
                className="mt-1 inline-block text-xs font-semibold text-[#48d87c] hover:underline"
              >
                Verify this email →
              </button>
            ) : null}
            {emailNote && (
              <p className="mt-1 text-xs text-gray-400">{emailNote}</p>
            )}
          </Field>
          <Field
            label="Phone number"
            required
            error={touched && !phoneOk ? PHONE_ERROR : undefined}
          >
            <input
              value={profile.phone}
              onChange={(e) => setProfile({ ...profile, phone: e.target.value })}
              inputMode="tel"
              autoComplete="tel"
              className={inputClass(touched && !phoneOk)}
            />
            {profile.phone_verified ? (
              <p className="mt-1 text-xs font-semibold text-[#48d87c]">✓ Verified</p>
            ) : (
              <Link
                href="/app/verify-phone?next=/app/profile"
                className="mt-1 inline-block text-xs font-semibold text-[#48d87c] hover:underline"
              >
                Verify this number →
              </Link>
            )}
          </Field>
          <Field label="Area in Lagos">
            <input
              value={profile.area ?? ""}
              onChange={(e) => setProfile({ ...profile, area: e.target.value })}
              placeholder="e.g. Lekki Phase 1"
              className={inputClass(false)}
            />
          </Field>
        </div>
        <PrimaryButton onClick={save} className="mt-6 w-full sm:w-auto sm:px-8">
          {saved ? "Saved ✓" : "Save Changes"}
        </PrimaryButton>
      </Card>

      <Card className="mt-6">
        <h2 className="text-lg font-bold">My vehicles</h2>
        <p className="mt-1 text-sm text-gray-400">
          {locksActive && subscription
            ? `${Math.min(vehicles.length, carLimit)} of ${carLimit} car${
                carLimit === 1 ? "" : "s"
              } covered by your current plan.`
            : `${vehicles.length} of ${carLimit} car${
                carLimit === 1 ? "" : "s"
              } covered by your current plan.`}
          {vehicles.length >= carLimit &&
            (locksActive && subscription && vehicles.length > carLimit
              ? " Cars beyond your plan's cover can't be washed until you upgrade or remove a covered car."
              : " Upgrade your plan to register more.")}
        </p>
        {swapStatus?.cycleEndsAt &&
          (() => {
            const unfilled = Math.max(0, carLimit - vehicles.length);
            const changesLeft = Math.max(
              0,
              Math.min(2, swapStatus.swapsLeft - unfilled)
            );
            return (
              <p className="mt-1 text-sm text-gray-400">
                You can change cars up to 2 times per cycle · {changesLeft}{" "}
                change{changesLeft === 1 ? "" : "s"} left, resets{" "}
                {fmtDate(swapStatus.cycleEndsAt)}.
              </p>
            );
          })()}
        {vehicleError && (
          <p className="mt-3 text-sm text-red-400">{vehicleError}</p>
        )}
        {vehicles.length === 0 ? (
          <p className="mt-3 text-sm text-gray-400">
            {loadError
              ? "Couldn't load your vehicles — try again above."
              : "No vehicles added yet."}
          </p>
        ) : (
          <div className="mt-4 space-y-3">
            {vehicles.map((v, vi) => {
              const detected = classifyVehicleLabel(v.label);
              const notCovered =
                locksActive &&
                !!subscription &&
                subscription.planId !== "referral" &&
                subscription.planId !== "gift" &&
                vi >= carLimit;
              return (
              <div
                key={v.id}
                className="flex items-center justify-between rounded-xl bg-[#0a0f0c] px-4 py-3"
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#20a957]/10 text-xl">
                    🚗
                  </div>
                  <div>
                    <p className="font-bold">{v.label}</p>
                    <p className="text-xs text-gray-400">
                      {[v.plate, v.color].filter(Boolean).join(" · ") || "—"}
                    </p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {classOptions.map((c) => {
                        const belowDetected =
                          locksActive &&
                          VEHICLE_CLASS_RANK[c] <
                            VEHICLE_CLASS_RANK[detected];
                        return (
                          <button
                            key={c}
                            type="button"
                            disabled={belowDetected}
                            title={
                              belowDetected
                                ? `Auto-detected as ${VEHICLE_CLASS_LABEL[detected]} — category can be raised, not lowered`
                                : undefined
                            }
                            onClick={() => setVehicleClass(v.id, c)}
                            className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${
                              v.bodyClass === c
                                ? "bg-[#20a957] text-white"
                                : "bg-white/10 text-gray-400"
                            } ${belowDetected ? "cursor-not-allowed opacity-35" : ""}`}
                          >
                            {categoryActive
                              ? VEHICLE_CLASS_SHORT[c]
                              : c === "saloon"
                                ? "Saloon"
                                : "SUV"}
                          </button>
                        );
                      })}
                    </div>
                    {locksActive && (
                      <p className="mt-1 text-[11px] text-gray-500">
                        Auto-detected as {VEHICLE_CLASS_LABEL[detected]} —
                        category can be raised, not lowered. Wrong
                        detection? Contact Support.
                      </p>
                    )}
                    {notCovered && (
                      <div className="mt-2">
                        <span className="inline-block rounded-full bg-red-500/10 px-2.5 py-1 text-[11px] font-bold text-red-400">
                          Not covered on your plan
                        </span>
                        <p className="mt-1.5 text-xs text-gray-400">
                          Your plan covers your first {carLimit} car
                          {carLimit === 1 ? "" : "s"}. Upgrade to wash
                          this car, or remove a covered car and this one
                          takes its place.
                        </p>
                      </div>
                    )}
                    {categoryActive && v.pendingActivation && (
                      <div className="mt-2">
                        <span className="inline-block rounded-full bg-amber-500/10 px-2.5 py-1 text-[11px] font-bold text-amber-200">
                          Pending activation
                        </span>
                        <p className="mt-1.5 text-xs text-gray-400">
                          This {VEHICLE_CLASS_LABEL[v.bodyClass]} is a
                          larger category than your current plan
                          {subscription?.pricedCategory
                            ? ` (${VEHICLE_CLASS_LABEL[subscription.pricedCategory]})`
                            : ""}
                          , so it can&apos;t be washed yet. Activate now
                          with a one-off top-up, or it activates free
                          when you renew.
                        </p>
                        <button
                          type="button"
                          disabled={topupBusy === v.id}
                          onClick={() => activateVehicle(v)}
                          className="mt-2 rounded-full bg-[#20a957] px-4 py-2 text-xs font-bold text-white transition-all duration-200 hover:bg-[#1a8a47] disabled:opacity-40"
                        >
                          {topupBusy === v.id
                            ? "Opening payment…"
                            : subscription?.pricedCategory
                              ? `Activate now — top-up ₦${categoryTopup(
                                  subscription.pricedCategory,
                                  v.bodyClass,
                                  subscription.washesRemaining
                                ).toLocaleString("en-NG")}`
                              : "Activate now"}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                <button
                  onClick={() => removeVehicle(v.id)}
                  className="text-sm font-semibold text-red-400"
                >
                  Remove
                </button>
              </div>
              );
            })}
          </div>
        )}
        <div className="mt-5 grid gap-3 border-t pt-5 sm:grid-cols-3">
          <input
            value={newVehicle.label}
            onChange={(e) => setNewVehicle({ ...newVehicle, label: e.target.value })}
            placeholder="Car, e.g. Toyota Camry"
            className={inputClass(false)}
          />
          <input
            value={newVehicle.plate}
            onChange={(e) => setNewVehicle({ ...newVehicle, plate: e.target.value })}
            placeholder={
              vehicles.length === 0
                ? "Plate (required), e.g. LAG-123-AB"
                : "Plate, e.g. LAG-123-AB"
            }
            className={inputClass(false)}
          />
          <input
            value={newVehicle.color}
            onChange={(e) => setNewVehicle({ ...newVehicle, color: e.target.value })}
            placeholder="Color"
            className={inputClass(false)}
          />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-gray-400">Category:</span>
          {classOptions.map((c) => {
            const detectedNew = classifyVehicleLabel(newVehicle.label);
            const chosen = newVehicleClass ?? detectedNew;
            const effective =
              locksActive &&
              VEHICLE_CLASS_RANK[chosen] < VEHICLE_CLASS_RANK[detectedNew]
                ? detectedNew
                : chosen;
            const active = effective === c;
            const belowDetected =
              locksActive &&
              VEHICLE_CLASS_RANK[c] < VEHICLE_CLASS_RANK[detectedNew];
            return (
              <button
                key={c}
                type="button"
                disabled={belowDetected}
                title={
                  belowDetected
                    ? `Auto-detected as ${VEHICLE_CLASS_LABEL[detectedNew]} — category can be raised, not lowered`
                    : undefined
                }
                onClick={() => setNewVehicleClass(c)}
                className={`rounded-full px-3 py-1.5 text-xs font-bold ${
                  active
                    ? "bg-[#20a957] text-white"
                    : "bg-white/10 text-gray-400"
                } ${belowDetected ? "cursor-not-allowed opacity-35" : ""}`}
              >
                {categoryActive
                  ? VEHICLE_CLASS_SHORT[c]
                  : VEHICLE_CLASS_LABEL[c]}
              </button>
            );
          })}
          <span className="text-xs text-gray-500">
            {locksActive
              ? "Auto-detected from the car — category can be raised, not lowered."
              : "Auto-detected from the car — tap to correct it."}
            {categoryActive
              ? " Your plan is priced by your largest car category; adding a larger car mid-cycle needs a top-up or waits for renewal."
              : ""}
          </span>
        </div>
        <button
          onClick={addVehicle}
          disabled={
            newVehicle.label.trim().length < 2 ||
            firstCarNeedsPlate ||
            vehicles.length >= carLimit
          }
          className="mt-3 rounded-full border border-[#20a957] px-5 py-2.5 transition-all duration-200 hover:bg-[#20a957]/10 text-sm font-bold text-[#48d87c] disabled:opacity-40"
        >
          + Add Vehicle
        </button>
      </Card>

      <Card className="mt-6">
        <h2 className="text-lg font-bold">Subscription</h2>
        {subscription ? (
          <div className="mt-3 space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-400">Plan</span>
              <span className="font-bold">
                {subscription.planName} · {subscription.price}/30 days
              </span>
            </div>
            {categoryActive && subscription.pricedCategory && (
              <div className="flex justify-between">
                <span className="text-gray-400">Priced category</span>
                <span className="font-bold">
                  {VEHICLE_CLASS_LABEL[subscription.pricedCategory]}
                </span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-gray-400">Washes remaining</span>
              <span className="font-bold">
                {subscription.washesRemaining} of {subscription.washesTotal}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Credits expire</span>
              <span className="font-bold">{fmtDate(subscription.expiresAt)}</span>
            </div>
            <Link
              href="/app/subscription"
              className="mt-3 block rounded-full bg-[#20a957] py-3 transition-all duration-200 hover:bg-[#1a8a47] text-center font-bold text-white"
            >
              Manage Subscription
            </Link>
          </div>
        ) : (
          <div className="mt-3">
            <p className="text-sm text-gray-400">No active subscription.</p>
            <Link
              href="/app/subscription"
              className="mt-3 block rounded-full bg-[#20a957] py-3 transition-all duration-200 hover:bg-[#1a8a47] text-center font-bold text-white"
            >
              View Plans
            </Link>
          </div>
        )}
      </Card>

      <div className="mt-6">
        <ReferralCard />
      </div>

      <Link href="/app/support" className="mt-6 block">
        <Card>
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="flex items-center gap-2 text-lg font-bold">
                🎧 Support
              </h2>
              <p className="mt-1 text-sm text-gray-400">
                Report a problem, see your reports and read replies from
                the WashSMART team.
              </p>
            </div>
            <span className="shrink-0 text-xl text-gray-400">→</span>
          </div>
        </Card>
      </Link>

      <footer className="mt-10 border-t border-white/10 pb-4 pt-6">
        <nav className="flex flex-wrap gap-x-6 gap-y-2 text-sm font-semibold">
          <Link href="/" className="text-gray-300 transition-colors hover:text-white">
            WashSMART website
          </Link>
          <Link href="/find-a-wash" className="text-gray-300 transition-colors hover:text-white">
            Find a wash
          </Link>
          <Link href="/app/support" className="text-gray-300 transition-colors hover:text-white">
            Support
          </Link>
          <Link href="/terms" className="text-gray-300 transition-colors hover:text-white">
            Terms of service
          </Link>
          <Link href="/privacy" className="text-gray-300 transition-colors hover:text-white">
            Privacy policy
          </Link>
        </nav>
        <p className="mt-4 text-xs text-gray-500">
          Powered by Yuec Avivar Limited
        </p>
        <p className="mt-1 text-xs text-gray-500">
          © 2026 WashSMART. All rights reserved.
        </p>
      </footer>
    </section>
  );
}
