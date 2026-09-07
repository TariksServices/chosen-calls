# RESOLVED (2026-09-07): Sabrina said YES — the timeline question is in

The bullet below was inserted into system-prompt.md Section 4.1's
Required list (after the area question), with her preferred phrasing
("how soon would you be looking"). Kept as the record of why the
question exists. Phase 2 reminder: confirm her agent's buyer_timeline
extraction field is active so the answer actually lands in leads.

---

# Original: the timeline question (was awaiting Sabrina's yes/no)

**Why it exists:** Sabrina's buyer list (name, phone, best contact,
bedrooms/bathrooms, area — no budget) contains none of the fields the
qualified-buyer rule keys on (`isBuyerQualified` requires name + phone
plus at least one of preapproval/timeline). Without one of those, none
of her buyer leads will ever carry the "Qualified Buyer" label in texts
or the dashboard. Tarik is asking her to allow ONE timeline question.
This file holds the exact ready-to-paste text so a "yes" is a
two-minute change.

**If she says YES**, insert this bullet into
[system-prompt.md](system-prompt.md) Section 4.1's **Required** list,
immediately after the "General area they're interested in" bullet (the
`<!-- pending-timeline -->` comment marks the spot):

```
- How soon they're looking to make a move — their timeline, in their
  own words. One natural question ("And how soon are you hoping to
  make a move?"); accept whatever they say, including "no idea yet,"
  and never press for a date.
```

Then delete the `<!-- pending-timeline -->` comment block and this
file's pending status, and confirm her agent's extraction field for
buyer timeline is active (Phase 2 notes in README.md).

**If she says NO**, delete the comment block anyway and record in
README.md that her leads deliberately never carry the Qualified Buyer
label — so nobody later reads the always-absent label as a bug.
