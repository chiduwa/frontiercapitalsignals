import test from "node:test";
import assert from "node:assert/strict";
import { isFintech } from "../lib/fintech.mjs";
import { cleanHeadline, pickReading } from "../lib/fintech-reading.mjs";

test("recognises fintech headlines and summaries", () => {
  for (const title of [
    "Ghana Mobile Money Transactions Approach GH¢5 Trillion",
    "Safaricom taps MTN, Vodacom networks to expand M-PESA payments",
    "Kenya: PAPSS Targets Lower Trade Costs, FX Reliance",
    "Flutterwave-Xoom Deal Fuels Nigeria's Digital Remittance Market",
    "Ghana Formalizes Crypto Market with New Regulatory Act",
  ]) assert.equal(isFintech({ title }), true, title);
  assert.equal(isFintech({ title: "New licence for Malawi firm", summary: "The payment service provider can now operate." }), true);
  assert.equal(isFintech({ title: "Kenyan importers skip the dollar", topic: "fintech" }), true);
});

test("leaves out stories that only mention remittances, crypto or payments in passing", () => {
  for (const post of [
    { title: "Malawi Faces SA Deportation Bill", summary: "The demand could affect remittances." },
    { title: "Malawi Xenophobia Fallout: Remittance Risk Intensifies" },
    { title: "Nigerian Market Shifts: Local Shares Outperform", summary: "Gold, crypto and dollar holdings lost value." },
    { title: "Contractors wait on road payments" },
    { title: "Opaque tender rules slow Uganda road works" },
  ]) assert.equal(isFintech(post), false, post.title);
});

const now = Date.parse("2026-12-27T00:00:00Z");
const source = { name: "Example Weekly", kind: "Newsletter", host: "example.com" };
const item = (title, link, isoDate = "2026-12-20T00:00:00Z") => ({ title, link, isoDate });

test("keeps the newest usable items from the publisher's own site", () => {
  const picked = pickReading(source, [
    item("🧠 Can you still run a bank on paper?", "https://www.example.com/p/paper", "2026-12-23T00:00:00Z"),
    item("Ah Shit, Here We Go Again", "https://example.com/p/again", "2026-12-22T00:00:00Z"),
    item("Sponsored elsewhere", "https://ads.example.net/x", "2026-12-21T00:00:00Z"),
    item("Script link", "javascript:alert(1)"),
    item("Older issue", "https://example.com/p/older", "2026-12-10T00:00:00Z"),
    item("Stale issue", "https://example.com/p/stale", "2026-09-30T00:00:00Z"),
  ], { now });
  assert.deepEqual(picked.map((p) => p.title), ["Can you still run a bank on paper?", "Older issue"]);
  assert.deepEqual(picked[0], { source: "Example Weekly", kind: "Newsletter", title: "Can you still run a bank on paper?", url: "https://www.example.com/p/paper", date: "2026-12-23" });
});

test("applies a source's own topic filter and tidies headlines", () => {
  const bank = { ...source, match: /\bMPC\b/ };
  const picked = pickReading(bank, [item("Tree Planting Initiative", "https://example.com/1"), item("MPC retains the CBR", "https://example.com/2")], { now });
  assert.deepEqual(picked.map((p) => p.title), ["MPC retains the CBR"]);
  assert.equal(cleanHeadline("  <b>Two</b>   words 🚀 "), "Two words");
});
