import test from "node:test";
import assert from "node:assert/strict";
import { countriesWithoutFeed, interleaveByCountry, sameStory } from "../lib/intel-sources.mjs";

const item = (country, sourceName, n) => ({ country, sourceName, id: `${country}-${sourceName}-${n}` });

test("takes countries in turn instead of draining the first feeds", () => {
  const candidates = [
    ...[1, 2, 3, 4, 5].map((n) => item("Malawi", "Nyasa Times", n)),
    ...[1, 2, 3, 4, 5].map((n) => item("Malawi", "Malawi24", n)),
    item("Ghana", "MyJoyOnline", 1),
    item("Kenya", "Capital FM", 1),
  ];
  const order = interleaveByCountry(candidates).map((c) => c.country);
  assert.deepEqual(order.slice(0, 3), ["Ghana", "Kenya", "Malawi"]);
});

test("caps a country per day, counting what today already has", () => {
  const candidates = [1, 2, 3, 4, 5, 6].map((n) => item("Malawi", n % 2 ? "Nyasa Times" : "Malawi24", n));
  assert.equal(interleaveByCountry(candidates, { cap: 4 }).length, 4);
  assert.equal(interleaveByCountry(candidates, { cap: 4, alreadyToday: { Malawi: 3 } }).length, 1);
});

test("alternates a country's feeds", () => {
  const candidates = [
    item("Nigeria", "BusinessDay", 1), item("Nigeria", "BusinessDay", 2), item("Nigeria", "BusinessDay", 3),
    item("Nigeria", "Premium Times", 1),
  ];
  assert.deepEqual(interleaveByCountry(candidates).map((c) => c.sourceName), ["BusinessDay", "Premium Times", "BusinessDay", "BusinessDay"]);
});

test("names focus countries left without a working feed", () => {
  const results = [
    { country: "Ghana", error: "Status code 404", itemCount: 0 },
    { country: "Ghana", error: "Feed not recognized", itemCount: 0 },
    { country: "Nigeria", itemCount: 5 },
    { country: "Kenya", itemCount: 0 },
    { country: "Malawi", itemCount: 10 },
    { country: "Uganda", itemCount: 10 },
  ];
  assert.deepEqual(countriesWithoutFeed(results), ["Ghana", "Kenya"]);
});

test("a topic lane has its own cap and leaves the countries' allowances alone", () => {
  const lane = (n) => ({ ...item("Africa", "WeeTracker", n), lane: "Fintech" });
  const candidates = [lane(1), lane(2), lane(3), item("Africa", "Africa Briefing", 1), item("Africa", "Africa Briefing", 2), item("Ghana", "MyJoyOnline", 1)];
  const queue = interleaveByCountry(candidates, { cap: 4, laneCaps: { Fintech: 2 } });
  assert.equal(queue.filter((c) => c.lane === "Fintech").length, 2);
  assert.equal(queue.filter((c) => !c.lane).length, 3);
  assert.equal(interleaveByCountry(candidates, { cap: 4, laneCaps: { Fintech: 2 }, alreadyToday: { Fintech: 2 } }).filter((c) => c.lane).length, 0);
});

test("spots one story under two headlines, not two similar funding rounds", () => {
  assert.equal(sameStory(
    "Grey\u2019s Paycheck hits $1 million one month after launch as it courts foreign salary earners",
    "Nigerian startup Grey\u2019s salary account Paycheck processes $1m in first month",
  ), true);
  assert.equal(sameStory(
    "Egyptian Fintech Axis Pay Raises USD 34.5 M Series A Led By EBRD",
    "Egyptian Fintech Bokra Raises USD 7.4 M Pre-Series A To Expand Into Nigeria",
  ), false);
});
