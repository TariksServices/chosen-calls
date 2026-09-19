import { describe, it, expect } from "vitest";
import { classifyOptOutKeyword } from "./smsOptOuts";

describe("classifyOptOutKeyword (review pass 19, #14)", () => {
  it("recognises Twilio's STOP family as a whole-message keyword", () => {
    for (const body of ["STOP", "stop", " Stop. ", "STOPALL", "unsubscribe", "Cancel", "END", "quit!"]) {
      expect(classifyOptOutKeyword(body)).toBe("opt_out");
    }
  });
  it("recognises the START family", () => {
    for (const body of ["START", "yes", "Unstop"]) expect(classifyOptOutKeyword(body)).toBe("opt_in");
  });
  it("ignores anything that is not the bare keyword", () => {
    for (const body of ["please stop calling", "stop it", "I said yes to the offer", "", "   ", "hello"]) {
      expect(classifyOptOutKeyword(body)).toBeNull();
    }
    expect(classifyOptOutKeyword(null)).toBeNull();
    expect(classifyOptOutKeyword(undefined)).toBeNull();
  });
});
