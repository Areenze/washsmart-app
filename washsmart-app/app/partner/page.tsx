"use client";

/* /partner — Partner App login.
 * Owners sign in with Partner ID, email or phone number + password.
 * Attendants (migration_042) sign in with the Partner ID + the PIN
 * their owner gave them — their app shows scanning only, never money. */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Brand, Logo } from "@/components/ui";
import PartnerInstallPrompt from "@/components/partner-install-prompt";
import {
  currentPartnerSession,
  listApprovedPartners,
  partnerLogin,
  staffLogin,
  takeLoginModeHint,
} from "@/lib/db/store";
import type { Partner } from "@/lib/db/types";

export default function PartnerLogin() {
  const router = useRouter();
  const [partners, setPartners] = useState<Partner[]>([]);
  const [mode, setMode] = useState<"owner" | "attendant">("owner");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [pin, setPin] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      if (await currentPartnerSession()) {
        router.replace("/partner/dashboard");
        return;
      }
      // Arriving via "Switch attendant" opens the Attendant tab directly.
      if (takeLoginModeHint() === "attendant") setMode("attendant");
      setPartners(await listApprovedPartners());
    })();
  }, [router]);

  const fill = (p: Partner) => {
    setIdentifier(p.partnerId);
    setError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === "attendant") {
      if (!identifier.trim() || !pin) {
        setError("Enter the Partner ID and your PIN to continue.");
        return;
      }
      setBusy(true);
      const res = await staffLogin(identifier, pin);
      setBusy(false);
      if (res.ok) {
        router.push("/partner/dashboard");
        return;
      }
      setError(res.error);
      return;
    }
    if (!identifier.trim() || !password) {
      setError("Enter your Partner ID, email or phone number and password to continue.");
      return;
    }
    setBusy(true);
    const res = await partnerLogin(identifier, password);
    setBusy(false);
    if (res.ok) {
      router.push("/partner/dashboard");
      return;
    }
    setError(
      res.reason === "unknown-identity"
        ? "We don't recognise that Partner ID, email or phone number. Check it and try again."
        : "Incorrect password for that account. Try again."
    );
  };

  return (
    <main className="min-h-screen bg-[#0a0a0a] text-[#f2f2f2]">
      <header className="border-b bg-[#151515] px-5 py-4">
        <div className="mx-auto flex max-w-7xl items-center justify-between">
          <Link href="/" className="flex items-center gap-2">
            <Logo />
            <Brand />
          </Link>
          <span className="rounded-md bg-[#ffffff]/15 px-2 py-1 text-[10px] font-bold tracking-[0.14em] text-[#ffffff]">
            PARTNER PORTAL
          </span>
        </div>
      </header>

      <section className="mx-auto max-w-xl px-5 py-10">
        <div className="rounded-3xl bg-[#101010] p-8 text-center text-white">
          <p className="text-sm text-white/60">WASHSMART PARTNER APP</p>
          <h1 className="mt-2 text-3xl font-bold">Partner Login</h1>
          <p className="mt-2 text-sm text-white/70">
            {mode === "owner"
              ? "Sign in with your Partner ID, email or phone number and password."
              : "Attendants: sign in with the Partner ID and the PIN your owner gave you."}
          </p>
        </div>

        <form
          onSubmit={submit}
          className="mt-6 rounded-3xl bg-[#151515] p-6 shadow-sm md:p-8"
        >
          <div className="flex rounded-full bg-[#0a0a0a] p-1 text-sm font-bold">
            {(
              [
                ["owner", "Owner"],
                ["attendant", "Attendant"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setMode(m);
                  setError(null);
                }}
                className={`flex-1 rounded-full px-4 py-2 ${
                  mode === m ? "bg-[#f5f5f5] text-[#0a0a0a]" : "text-gray-400"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="mt-5 block text-sm font-bold" htmlFor="partner-id">
            {mode === "owner"
              ? "Partner ID, email or phone number"
              : "Partner ID"}
          </label>
          <input
            id="partner-id"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            placeholder={
              mode === "owner"
                ? "e.g. WS-2026-0001, you@example.com or 0803 123 4567"
                : "e.g. WS-2026-0001"
            }
            autoComplete="username"
            className="mt-2 w-full rounded-xl border border-white/10 px-4 py-3 text-sm outline-none focus:border-[#ffffff]"
          />
          <p className="mt-1 text-xs text-gray-500">
            {mode === "owner"
              ? "Your Partner ID was issued when your application was approved — or use the email or phone number on your account."
              : "The car wash's Partner ID — tap your car wash below to fill it in."}
          </p>

          {mode === "owner" ? (
            <>
              <label className="mt-5 block text-sm font-bold" htmlFor="password">
                Password
              </label>
              <div className="relative">
                <input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Your partner password"
                  autoComplete="current-password"
                  className="mt-2 w-full rounded-xl border border-white/10 px-4 py-3 pr-16 text-sm outline-none focus:border-[#ffffff]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((s) => !s)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 pt-2 text-xs font-bold text-[#ffffff]"
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </>
          ) : (
            <>
              <label className="mt-5 block text-sm font-bold" htmlFor="pin">
                Your PIN
              </label>
              <input
                id="pin"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                value={pin}
                onChange={(e) =>
                  setPin(e.target.value.replace(/\D/g, "").slice(0, 6))
                }
                placeholder="4–6 digit PIN from your owner"
                className="mt-2 w-full rounded-xl border border-white/10 px-4 py-3 text-sm outline-none focus:border-[#ffffff]"
              />
              <p className="mt-1 text-xs text-gray-500">
                Forgot your PIN? Your owner can reset it from their Staff page.
              </p>
            </>
          )}

          {error && (
            <p className="mt-4 rounded-xl bg-red-500/10 p-3 text-sm font-semibold text-red-300">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="mt-6 w-full rounded-xl bg-[#f5f5f5] py-4 text-lg font-bold text-[#0a0a0a] disabled:opacity-60"
          >
            {busy ? "Signing in…" : "Sign In"}
          </button>

          {mode === "owner" && (
            <p className="mt-3 text-center text-sm">
              <Link
                href="/partner/forgot-password"
                className="font-bold text-[#ffffff]"
              >
                Forgot password?
              </Link>
            </p>
          )}
        </form>

        <div className="mt-6">
          <PartnerInstallPrompt />
        </div>

        <div className="mt-6 rounded-3xl border-2 border-dashed border-[#ffffff]/30 bg-[#ffffff]/10 p-6">
          <p className="text-sm font-bold text-[#ffffff]">
            🔑 Approved partners — tap to fill your Partner ID
          </p>
          <p className="mt-1 text-xs text-gray-400">
            {mode === "owner" ? (
              <>
                Your password was issued privately when your application was
                approved.{" "}
                <Link
                  href="/partner/forgot-password"
                  className="font-bold text-[#ffffff]"
                >
                  Reset it here
                </Link>{" "}
                if you need a new one.
              </>
            ) : (
              "Your PIN was given to you by the car wash owner. Ask them to reset it if you have forgotten it."
            )}
          </p>
          <div className="mt-4 space-y-2">
            {partners.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => fill(p)}
                className="w-full rounded-2xl bg-[#151515] p-4 text-left shadow-sm hover:border hover:border-[#ffffff]"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-bold">{p.name}</p>
                    <p className="mt-0.5 font-mono text-xs text-gray-400">
                      ID: {p.partnerId}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs font-bold text-[#ffffff]">
                    Fill →
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>

        <p className="mt-6 text-center text-xs text-gray-500">
          Not a partner yet?{" "}
          <Link href="/join" className="font-bold text-[#ffffff]">
            Apply here
          </Link>
        </p>
      </section>
    </main>
  );
}
