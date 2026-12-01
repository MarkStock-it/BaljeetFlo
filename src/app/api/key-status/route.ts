import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/requireUser";
import { getStore } from "@/lib/store";
import { getUserApiKey, keySource } from "@/lib/ai/route-helpers";
import { appApiKey, keyHealth } from "@/lib/ai/gemini";

/**
 * GET: which key the app will use, and whether Google accepts it right now.
 *
 * The old version answered `verified: true` as soon as a stored key decrypted,
 * so a revoked key still read "Active" while every AI feature had already
 * fallen back to the regex parser. The check is a real ping now, cached for
 * five minutes in gemini.ts so a settings page cannot burn quota.
 */
export async function GET() {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const source = keySource(user);
  if (source === "none") {
    return NextResponse.json({ configured: false, verified: false, source });
  }

  const key = await getUserApiKey(user);
  if (!key) {
    // Stored but undecryptable: DATA_ENC_KEY changed? Treat as broken.
    return NextResponse.json({ configured: false, verified: false, broken: true, source });
  }

  const health = await keyHealth(key);

  // A dead personal key is not a dead app: the shared key still answers, so
  // say that instead of showing a red badge the user cannot act on.
  if (!health.ok && source === "user" && appApiKey()) {
    return NextResponse.json({
      configured: true,
      verified: true,
      source: "app",
      fallback: true,
      message: `Your saved key is being rejected, so BudgetFlow is using the app's own key. ${health.message}`,
    });
  }

  return NextResponse.json({
    configured: true,
    verified: health.ok,
    source,
    message: health.ok ? undefined : health.message,
  });
}

/** DELETE: remove the stored key (user replaces or revokes it). */
export async function DELETE() {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await getStore().updateUser(user.id, { geminiApiKeyEnc: null });
  return NextResponse.json({ ok: true });
}
