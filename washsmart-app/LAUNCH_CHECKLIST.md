# WashSMART — Pre-Launch Checklist

Last updated: 2026-12-24. Supersedes the 2026-10-08 version (figures
below are current; anything from October not repeated here is stale).

## Current pricing (live, category pricing since 2026-12-22)
- Promo per wash — subscriber: Compact ₦2,000 / Saloon ₦2,500 /
  SUV-Crossover ₦3,000 / Large ₦3,500.
- Partner settlement (net, no fee deducted): ₦1,500 / ₦2,000 /
  ₦2,500 / ₦3,000 by category, paid twice monthly. Extras session
  ₦2,500 flat net.
- Plans (Saloon anchor): Basic ₦10,000/4 · Standard ₦15,000/6 ·
  Premium ₦20,000/8 · Premium Plus ₦25,000/8. Plan priced by largest
  covered car; partner paid by car washed.
- Standard pricing revised 2026-12-24 (reprice traction-gated,
  promo live through at least Q1 2027): per wash Compact ₦2,000 /
  Saloon ₦2,500 / SUV ₦3,500 / Large ₦4,000; partner rates at
  reprice ₦1,500 / ₦2,000 / ₦2,750 / ₦3,250.
- Field-agent commission (locked 2026-12-07): ₦5,000 activation
  split (₦2,500 @ 60 paid verified washes/90d + ₦2,500 @ 120/9mo),
  ₦50/wash trail 6 months, ₦30,000/partner lifetime cap. Pure
  commission; optional ₦25k/mo activity allowance still undecided.

## True position
- Real signed partners: **0** (three approved records are test data).
  Partner onboarding + waitlist growth come before launch steps.
- Gate up: washsmart.ng serves holding page + waitlist; /join,
  /terms, /privacy exempt; partner./agent. subdomains are role
  doors. Full site at washsmart-alpha.vercel.app.
- Paystack business fully verified (2026-12-17); app still on TEST
  keys by sequence. Supabase free tier until launch step.
- Migrations run through 061 (2026-12-24); migration_062
  (payment flags / refund-dispute freeze) prepared, run pending.

## Launch sequence (Mm's order)
- [ ] Onboard real partners (applications → inspections → approvals);
      grow + read waitlist as demand map
- [ ] Run migration_062 in Supabase SQL Editor
- [ ] Supabase Pro + Vercel Pro upgrades
- [ ] Paystack test → live key swap in Vercel Production
      (`PAYSTACK_SECRET_KEY`, `NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY`);
      confirm partner bank name resolution works on live keys
- [ ] One real-card purchase, confirm washes mint; refund via
      Paystack dashboard if desired (refund webhook now flags +
      freezes the pack — verify it fires)
- [ ] Gate lift: `GATE_LIFTED = true` in proxy.ts + redeploy;
      switch referral link + welcome-email dashboard URL from
      washsmart-alpha.vercel.app to washsmart.ng (marked in code)
- [ ] Waitlist launch email (Resend Audience/Broadcast); align
      early-bird copy per category first
- [ ] Production smoke test: signup → onboarding → purchase →
      QR redeem → review; real-camera QR test on iPhone/Safari

## Compliance / legal (in progress, not launch-blocking per Mm)
- [ ] NDPC registration: finish portal (Section 7 verify → pay
      ₦10,000 max), send fee-waiver letter, get certificate →
      resubmit Termii branded 'WashSMART' sender (currently
      'OE Alert'); SCUML e-certificate still pending issuance
- [ ] WashSMART trademark filing (Classes 37 + 35 first)
- [ ] Lawyer review: Terms, Privacy, Partner Terms, field-agent
      offer letter (all in-house drafts)
- [ ] 2FA on Vercel / GitHub / Supabase / Paystack / Termii;
      recheck Vercel Deployment Protection before real user data

## Known open items
- [ ] Early-bird price lock (waitlist + first 100, 3 cycles) not yet
      enforced in app — needed before any reprice
- [ ] Promo "first 100 subscribers" copy softening if promo runs
      past 100 subscribers
- [ ] Web push not built (scope unanswered: low-credit only vs
      + expiry)
- [ ] Cleanup sweep parked by Mm (test partners in public
      directory, claim corrections in old materials) — do not start
      without his word
- [ ] Agent payouts manual Phase 1

## Done (verified)
- [x] Category pricing + integrity locks live (car-cap, raise-only
      category, pending activation/top-up, guest/referral caps)
- [x] 2026-12-24 gaps audit batches 1–2 closed (money integrity,
      doors/service worker, extras, PIN/lockout); batch 3 in flight
- [x] Brand unified: W tile everywhere, logo clickable home;
      Play Store / App Store "coming soon" badges live
- [x] Attendant PIN accounts (no money data), settlement bank
      capture, support tickets all doors
- [x] Resend email + Termii SMS OTP live; Paystack webhook HMAC
      activation live
