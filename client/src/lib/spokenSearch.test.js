import { describe, expect, it } from "vitest";
import { searchWords, spokenChoice } from "./spokenSearch";

describe("searchWords", () => {
  it.each([
    ["Hey, I want to look at all the WaveGuard Bronze customers.", "Bronze"],
    ["I want to look at all the customer, like Wave Car Bronx customers", "Bronze"],
    ["Show me Wave Car Bronx customers", "Bronze"],
    ["WaveGuard Gold", "Gold"],
    ["Show me customers who owe us money", "owes"],
    ["find customers with no card", "no card"],
    ["Can you pull up Susan Taylor?", "Susan Taylor"],
  ])("%s", (words, wanted) => {
    expect(searchWords(words)).toEqual({ words: wanted, whole: true });
  });
  it("leaves plain words as they were heard", () => {
    expect(searchWords("Erick Casillas.")).toEqual({ words: "Erick Casillas", whole: false });
    expect(searchWords("Bronx Avenue")).toEqual({ words: "Bronx Avenue", whole: false });
  });
});

describe("spokenChoice", () => {
  const piles = [["all", "All"], ["unanswered", "Unanswered"], ["unread", "Unread"], ["spam", "Spam"]];
  it.each([
    ["Show me all the unread texts.", "unread"], ["unanswered", "unanswered"], ["Go to spam", "spam"], ["Show me all messages", "all"],
    ["Susan unread", null], ["texts", null], ["not spam", null],
  ])("%s", (words, wanted) => expect(spokenChoice(words, piles)).toBe(wanted));
});
