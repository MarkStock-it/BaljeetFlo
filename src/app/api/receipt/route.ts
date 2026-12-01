import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/requireUser";
import { getUserApiKey, buildBudgetState, fmt } from "@/lib/ai/route-helpers";
import { RECEIPT_VISION_PROMPT } from "@/lib/ai/prompts";
import { geminiImageJson } from "@/lib/ai/gemini";
import { calculateSafeToSpend } from "@/lib/engine/budget";
import { getStore } from "@/lib/store";

const uuid = () => globalThis.crypto.randomUUID();

const UNREADABLE = "We couldn't read that receipt. What did you spend? (chat fallback)";

type ReceiptDraft = {
  vendor?: string;
  items?: { note: string; amount: number }[];
  total?: number;
  categoryIdGuess?: string;
  confidence?: number;
  error?: string;
};

/**
 * POST { imageBase64, mime } → draft (NOT committed; user must approve).
 *
 * Vision rides the same model chain as every other AI call. It used to POST to
 * gemini-2.0-flash directly with the key in the query string, which failed two
 * ways: that model is retired (404), and a key in a URL ends up in access logs.
 */
export async function POST(req: Request) {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { imageBase64, mime } = (await req.json()) as { imageBase64?: string; mime?: string };

  if (!imageBase64) {
    return NextResponse.json({ error: "That image came through empty. Try the photo again." }, { status: 400 });
  }

  const apiKey = await getUserApiKey(user);
  if (!apiKey) {
    return NextResponse.json(
      { error: "Receipt check needs an AI key. Add one in Setup, or type the expense in chat." },
      { status: 400 }
    );
  }

  const state = await buildBudgetState(user.id);
  let draft: ReceiptDraft;
  try {
    draft = await geminiImageJson<ReceiptDraft>({
      apiKey,
      prompt: RECEIPT_VISION_PROMPT,
      imageBase64,
      mime: mime ?? "image/jpeg",
    });
  } catch {
    return NextResponse.json({ error: UNREADABLE }, { status: 422 });
  }

  if (draft.error || !draft.total) {
    return NextResponse.json({ error: UNREADABLE }, { status: 422 });
  }

  return NextResponse.json({
    draft: {
      ...draft,
      categoryId:
        draft.categoryIdGuess && state.categories.some((c) => c.id === draft.categoryIdGuess)
          ? draft.categoryIdGuess
          : null,
    },
  });
}

/** PUT { draft, categoryId? }: user approved; commit all line items. */
export async function PUT(req: Request) {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { draft, categoryId } = (await req.json()) as {
    draft: ReceiptDraft & { categoryId?: string | null };
    categoryId?: string;
  };

  const store = getStore();
  const state = await buildBudgetState(user.id);
  const catId = categoryId ?? draft.categoryId ?? null;
  const committed: string[] = [];

  // Each line item continues from the balance the one before it left, so a
  // three-item receipt no longer records the same "before" three times.
  let running = calculateSafeToSpend(state);

  for (const item of draft.items ?? [{ note: draft.vendor ?? "Receipt total", amount: draft.total ?? 0 }]) {
    const before = running;
    const after = Math.max(0, before - item.amount);
    const id = uuid();
    await store.addTransaction({
      id,
      userId: user.id,
      categoryId: catId,
      amount: item.amount,
      vendor: draft.vendor ?? null,
      note: item.note,
      source: "receipt",
      rawInput: JSON.stringify(draft),
      spentAt: new Date(),
      stsBefore: before,
      stsAfter: after,
      flagged: false,
      refundedFrom: null,
    });
    committed.push(id);
    running = after;
  }

  await store.addChatMessage({
    id: uuid(),
    userId: user.id,
    role: "assistant",
    kind: "receipt_draft",
    payload: {
      text: `Receipt approved. ${fmt(draft.total ?? 0)} at ${draft.vendor ?? "unknown"} logged as ${draft.items?.length ?? 1} line items. Safe-to-Spend: ${fmt(running)}.`,
    },
    createdAt: new Date(),
  });

  return NextResponse.json({ ok: true, committed, stsAfter: running });
}
