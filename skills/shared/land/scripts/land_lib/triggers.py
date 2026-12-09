"""Which of the user's words enter land mode, leave it, or waive their review or the preview. Pure: text in, intent out.

A trigger counts only as an instruction, never as a topic: "commit this" lands, "這個 commit 在做什麼" and "explain the
merge conflict" do not. Autorun's filter drops quoted and pasted text, code, and system-made prompts first. What is left
is cut into sentences and each sentence into clauses at a conjunction or a colon (a colon opens a list, so a negation
before it still holds over the list), and a clause enters only when it is, whole:

    clause := LEAD* [POLITE LEAD*] VERB [OBJECT] TAIL* [POLITE_TAIL] [?]

LEAD is a word that may open an instruction ("ok", "please", "幫我", "直接"), VERB OBJECT is one landing verb with at
most a landing object ("commit the changes", "push 上去", "開個 PR"), and TAIL a filler ("now", "吧", "一下"). Anything
else in the clause makes the word a topic: a determiner before it ("the merge"), another object after it ("merge these
two files"), or a question ("should we ship this?"). A question mark is allowed only in a polite request ("can you
commit this?", "可以幫我 commit 嗎"). A sentence that negates anything ("don't commit and push yet") enters nowhere.

`~/.agents/land/config.json` may replace `enter`, `exit`, `bypass`, or `no_preview` whole, as autorun's config does for its lists;
each `enter` pattern is one VERB [OBJECT] alternative.
"""
from __future__ import annotations

import dataclasses
import json
import re
from typing import Literal, Optional

from . import paths, siblings

SENTENCE_BREAK = r"[\n，。,.!！；;（）()]|\x00"
CONJUNCTION = (r"\s*[:：、&]\s*|\s+(?:and then|and|then)\s+|然後|然后|接著|接着|並且|并且|(?<=[了完後后])就|"
               r"\s*(?:跟|和|以及|還有|还有)\s*")

LEAD_WORD = (r"(?:(?:ok(?:ay)?|sure|yes|yep|yeah|great|good|nice|cool|perfect|alright|all right|lgtm|looks good|now|just|please|"
             r"pls|go ahead and|go ahead|you can|let'?s|so|then|and|also)\b|好的?|好啦|嗯|那就|那|就|請|请|幫我|帮我|幫忙|帮忙|直接|現在|现在|"
             r"都|全部|一起|先|再)")
LEAD = rf"(?:{LEAD_WORD}[\s,，]*)*"
POLITE = r"(?:(?:(?:can|could|would|will)\s+(?:you|u)(?:\s+please)?)\b|可以|可不可以|能不能|能|麻煩|麻烦)\s*"
TAIL_WORD = (r"(?:(?:now|please|pls|for me|up|in|too|already|as well|right away|first|thanks|thank you)\b|吧|一下|起來|起来|進去|"
             r"进去|了|喔|哦|啊|呀|囉|啰|謝謝|谢谢)")
TAIL = rf"(?:\s*{TAIL_WORD})*\s*"
POLITE_TAIL = r"(?:好嗎|好吗|可以嗎|可以吗|好不好|\bok(?:ay)?\b)\s*"
ASKS = r"(?:[?？]|嗎|吗)?"
QUESTION_END = r"(?:[?？]|嗎|吗|呢)\s*$"
NEGATION = (r"(?:\b(?:don'?t|do not|not|never|no need to|shouldn'?t|won'?t|can'?t|cannot|without)\b|不要|不用|別|别|先不|還不|还不|"
            r"暫時不|暂时不|不必|勿|不能|不准)")

OBJECT = (r"(?:it|this|that|them|these|those|everything|all(?: of it)?|"
          r"(?:the|my|your|our|these|those|this|that|all(?: the)?) (?:changes?|work|fix(?:es)?|files?|edits?|rest|branch|commits?))")
ZH_OBJECT = r"(?:這些|这些|這個|这个|那些|那個|那个)?\s*(?:改動|改动|修改|變更|变更|東西|东西)"
TO_REMOTE = r"(?:origin|github|remote|the remote|main|master)"
ENTER = [
    rf"commit(?:\s+{OBJECT})?(?:\s*{ZH_OBJECT})?(?:\s+to\s+(?:main|master|the (?:main|default) branch))?",
    rf"push(?:\s+{OBJECT})?(?:\s+(?:up\s+)?to\s+{TO_REMOTE})?(?:\s*(?:上去|到\s*(?:github|遠端|远端|origin|main|remote)))?",
    r"推(?:上去|到\s*(?:github|遠端|远端|origin|main|remote))",
    rf"merge(?:\s+(?:{OBJECT}|(?:(?:the|this|that)\s+)?(?:pr|pull request)(?:\s*#?\d+)?|#\d+))?(?:\s+(?:into|to)\s+main)?",
    rf"ship(?:\s+{OBJECT})?(?:\s+to\s+(?:prod|production))?",
    r"(?:open|create|make|send|raise|file|submit)\s+(?:(?:a|an|the|one)\s+)?(?:pr|pull request|pull-request)"
    r"(?:\s+(?:for (?:it|this|these changes|the changes|me)|against main|to main|on github))?",
    r"(?:開|开|發|发|送|提|建立?)\s*(?:一\s*)?(?:個|个)?\s*(?:pr|pull request)",
]
EXIT = [r"(?:^|\s)/land\s+off\b"]
SLASH = r"(?:^|(?<=\s)){}(?![\w/-])"
BYPASS = [
    SLASH.format("/no-review"),
    r"這次不用給我\s*review", r"这次不用给我\s*review", r"這次不用(?:我)?\s*review", r"这次不用(?:我)?\s*review",
    r"不用等我的?\s*review", r"這次不需要我的?\s*review", r"这次不需要我的?\s*review",
    r"\b(?:no|skip)\s+(?:my\s+)?review\s+(?:needed\s+)?(?:this time|for this (?:one|pr|change))\b",
    r"\bthis (?:one|pr|change) (?:does not|doesn'?t) need (?:my|a) review\b",
    r"\b(?:merge|ship|land|push) (?:it|this)(?: one)?(?P<cut>\s+without (?:my|a|any) review)\b",
]
NO_PREVIEW = [SLASH.format("/no-preview")]
SLASH_LAND = re.compile(r"(?:^|(?<=\s))/land(?:\s+#?(?P<pr>\d+))?(?![\w/-])(?!\s+off\b)", re.I)
PUSHES = ("push", "推", "merge", "ship", "/land")


@dataclasses.dataclass(frozen=True)
class Intent:
    """What one prompt asks of land. `bypass` can ride with `enter` ("ship it, 這次不用給我 review") or come alone while a
    landing is in flight."""

    kind: Optional[Literal["enter", "exit"]]
    trigger: Optional[str] = None  # the landing words as typed, lead-ins dropped: "push 上去", "開個 PR", "/land 12"
    pr: Optional[int] = None       # `/land <pr>`
    bypass: Optional[str] = None   # the matched bypass sentence, as typed
    waives: Literal["review", "preview"] = "review"  # what `bypass` waives: a review waiver also waives the preview


NONE = Intent(kind=None)


def patterns() -> dict[str, list[str]]:
    """ENTER, EXIT, BYPASS, and NO_PREVIEW with `~/.agents/land/config.json` merged over them, list by list."""
    merged = {"enter": ENTER, "exit": EXIT, "bypass": BYPASS, "no_preview": NO_PREVIEW}
    try:
        data = json.loads(paths.config().read_text())
    except (OSError, ValueError):
        return merged
    if isinstance(data, dict):
        for key in merged:
            if isinstance(data.get(key), list) and all(isinstance(p, str) for p in data[key]):
                merged[key] = data[key]
    return merged


def sentences(text: str) -> list[str]:
    """The text cut at sentence punctuation; a question mark stays with the sentence it ends."""
    marked = re.sub(r"([?？])", "\\1\x00", text)
    return [s.strip() for s in re.split(SENTENCE_BREAK, marked) if s and s.strip()]


def clauses(sentence: str) -> list[str]:
    return [c.strip() for c in re.split(CONJUNCTION, sentence, flags=re.I) if c and c.strip()]


def instruction(clause: str, verbs: list[str]) -> Optional[str]:
    """The landing words when the whole clause is an instruction to land, else None."""
    for verb in verbs:
        v = rf"(?P<verb>{verb})"
        forms = (rf"{LEAD}{v}{TAIL}", rf"{LEAD}{POLITE}{LEAD}{v}{TAIL}{ASKS}", rf"{LEAD}{v}{TAIL}{POLITE_TAIL}{ASKS}")
        for form in forms:
            found = re.fullmatch(form, clause, re.I)
            if found:
                return found.group("verb").strip()
    return None


def _unnegated(sentence: str, pattern: str) -> Optional[re.Match[str]]:
    """The pattern's match in the sentence when nothing before it there negates it, and the sentence is no question."""
    found = re.search(pattern, sentence, re.I)
    if not found or re.search(NEGATION, sentence[:found.start()], re.I) or re.search(QUESTION_END, sentence):
        return None
    return found


def _bypass(own: str, listed: list[str]) -> tuple[Optional[str], str]:
    """(the bypass sentence, `own` with it cut out) when a sentence that is not a question holds one and nothing before it
    in that sentence negates it ("Do not skip my review this time"). A line that asks anything, or quotes ("> ..."), waives
    nothing: "How does /no-review work, exactly?" is a question even though its waiver clause is not."""
    told = [line for line in own.split("\n") if not line.lstrip().startswith(">") and not re.search(r"[?？]|嗎|吗", line)]
    for sentence in (s for line in told for s in sentences(line)):
        for pattern in listed:
            found = _unnegated(sentence, pattern)
            if found:
                cut = found.span("cut") if "cut" in found.re.groupindex and found.group("cut") else found.span()
                return found.group(0).strip(), own.replace(sentence, sentence[:cut[0]] + sentence[cut[1]:], 1)
    return None, own


def intent(prompt: str) -> Intent:
    """The prompt's intent, or NONE. Exit wins over enter. Among the clauses that enter, one whose verb pushes wins, so
    "commit and push" records push; `/land` anywhere is an instruction unless its sentence negates it before it."""
    words = siblings.words()
    if not prompt or words.is_system_prompt(prompt):
        return NONE
    own = words.users_own_words(prompt)
    listed = patterns()
    if any(_unnegated(sentence, p) for sentence in sentences(own) for p in listed["exit"]):
        return Intent(kind="exit")
    bypass, rest = _bypass(own, listed["bypass"])
    skip_preview, rest = _bypass(rest, listed["no_preview"])
    waives: Literal["review", "preview"] = "review" if bypass or not skip_preview else "preview"
    bypass = bypass or skip_preview
    for sentence in sentences(rest):
        slash = _unnegated(sentence, SLASH_LAND.pattern)
        if slash:
            pr = int(slash.group("pr")) if slash.group("pr") else None
            return Intent(kind="enter", trigger=slash.group(0).strip(), pr=pr, bypass=bypass, waives=waives)
    found = []
    for sentence in sentences(rest):
        if re.search(NEGATION, sentence, re.I):
            continue
        parts = clauses(sentence)
        # A question asks only in its last clause: "commit and push 是什麼意思?" orders neither.
        if re.search(QUESTION_END, sentence):
            parts = parts[-1:]
        found += [hit for hit in (instruction(c, listed["enter"]) for c in parts) if hit]
    if not found:
        return Intent(kind=None, bypass=bypass, waives=waives) if bypass else NONE
    trigger = next((hit for hit in found if pushes(hit)), found[0])
    return Intent(kind="enter", trigger=trigger, bypass=bypass, waives=waives)


def starts_a_run(prompt: str) -> bool:
    """Whether autorun's own trigger in the user's words starts an autonomous run with this prompt."""
    return bool(prompt) and bool(siblings.words().enter_trigger(prompt))


def pushes(trigger: Optional[str]) -> bool:
    """Whether the user's landing words ask for a push: push, merge, ship, or /land, never commit or 開 PR alone."""
    return (trigger or "").strip().lower().startswith(PUSHES)
