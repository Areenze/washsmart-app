/* Branded 404 (audit 2026-12-24, item 17) — every host, both role
 * doors included: unknown paths land here instead of the unbranded
 * Next default. "/" is door-relative, so on partner./agent. it
 * returns to that door's login, elsewhere to the homepage. */

import Link from "next/link";

export default function NotFound() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[#0a0f0c] px-5 text-[#e9f2ec]">
      <div className="w-full max-w-md rounded-3xl bg-[#111a14] p-10 text-center shadow-sm">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/brand/washsmart-mark.png"
          alt="WashSMART"
          width={64}
          height={64}
          className="mx-auto rounded-[22%]"
        />
        <h1 className="mt-5 text-2xl font-bold">Page not found</h1>
        <p className="mt-2 text-sm text-gray-400">
          That page doesn&apos;t exist on WashSMART. Check the link, or head
          back home.
        </p>
        <Link
          href="/"
          className="mt-6 block w-full rounded-xl bg-[#20a957] py-3 font-bold text-white transition-all duration-200 hover:bg-[#1a8a47]"
        >
          Back to WashSMART
        </Link>
      </div>
    </main>
  );
}
