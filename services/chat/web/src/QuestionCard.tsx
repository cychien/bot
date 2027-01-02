import { CheckIcon, ChromeIcon, CursorInWindowIcon, PencilEdit02Icon } from "@hugeicons/core-free-icons";
import { type FormEvent, type KeyboardEvent, useId, useState } from "react";
import type { ShareKind } from "../../src/wire";
import { ShareRequest } from "./Sharing";
import { CardClose, CardHead, CardState } from "./cardParts";
import RichText from "./RichText";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { isTouch } from "./ui/media";

export interface QuestionProps {
  question: string;
  context: string;
  options: string[];
  multi: boolean;
  share?: { kind: ShareKind; card: string };
  open: boolean;
  outcome: string | null;
  /** What the owner picked, once they answered with the options. */
  picked: string[] | null;
  answer: string | null;
  /** Something has to be done on the bot's computer, or in its Chrome on the owner's Mac. */
  place: "screen" | "chrome" | null;
  /** Shows that place. Null where it cannot be shown from here, or is already. */
  onOpen: (() => void) | null;
  /** The bot's Chrome is on another device. */
  elsewhere: boolean;
  onAnswer: (answer: string[]) => void;
  onDismiss: () => void;
}

const letter = (i: number) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));

export function QuestionCard(props: QuestionProps) {
  const { question, context, options, open, outcome, picked, answer, place, onDismiss } = props;
  if (place) return <ComputerCard {...props} />;
  return (
    <>
      <div className="flex items-start gap-2">
        <div className="jr-markdown card-question"><RichText card>{question}</RichText></div>
        {open && <CardClose label="Dismiss" disabled={picked !== null} onClick={onDismiss} />}
      </div>
      {context && <div className="jr-markdown text-14 text-ink-2"><RichText card>{context}</RichText></div>}
      {open && props.share && !picked && <ShareRequest {...props.share} onAnswer={props.onAnswer} />}
      {open ? <Answer {...props} /> : answer && !props.share ? <Answered>{answer}</Answered> : (
        <>
          {outcome !== "Dismissed" && options.length > 0 && (
            <ol className="m-0 grid list-none gap-1 p-0 text-14 text-ink-2 [overflow-wrap:anywhere]">
              {options.map((option, i) => <li key={i} className="flex gap-2"><span className="w-3.5 shrink-0 text-ink-3">{letter(i)}</span>{option}</li>)}
            </ol>
          )}
          {outcome && <CardState>{outcome}</CardState>}
        </>
      )}
    </>
  );
}

function Answered({ children }: { children: string }) {
  return (
    <p className="m-0 flex animate-fade-in items-start gap-1.5 text-14 text-ink-2 [overflow-wrap:anywhere]">
      <Icon icon={CheckIcon} size={16} className="mt-0.75 shrink-0" />
      <span className="line-clamp-2">{children}</span>
    </p>
  );
}

/** The options as one list, with room at its end for an answer that is none of them. */
function Answer({ options, multi, picked, onAnswer, share }: QuestionProps) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [own, setOwn] = useState("");
  const field = useId();
  const answered = picked !== null;
  const shown = picked ?? chosen;
  const written = own.trim() !== "";
  const answer = [...(multi ? options.filter((option) => chosen.includes(option)) : []), ...(written ? [own.trim()] : [])];

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (answer.length && !answered) onAnswer(answer);
  }

  return (
    <form className="card-answers" data-answered={answered || undefined} onSubmit={submit}>
      {options.map((option, i) => {
        const on = shown.includes(option);
        return (
          <button
            key={option}
            type="button"
            className={cx("card-option", on && "picked")}
            role={multi ? "checkbox" : undefined}
            aria-checked={multi ? on : undefined}
            disabled={answered}
            onClick={() => (multi ? setChosen((before) => (before.includes(option) ? before.filter((other) => other !== option) : [...before, option])) : onAnswer([option]))}
          >
            <span className="card-letter" aria-hidden="true">{on ? <Icon icon={CheckIcon} size={14} /> : letter(i)}</span>
            {option}
          </button>
        );
      })}
      <div className="card-own-row">
        <span className="card-letter" aria-hidden="true"><Icon icon={PencilEdit02Icon} size={14} /></span>
        <label htmlFor={field} className="sr-only">Your answer</label>
        <textarea
          id={field}
          rows={1}
          value={own}
          disabled={answered}
          placeholder={share?.kind === "location" ? "Neighborhood or landmark" : options.length ? "Something else" : "Type your answer"}
          className="card-own"
          onChange={(event) => setOwn(event.target.value)}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || isTouch()) return;
            event.preventDefault();
            submit();
          }}
        />
        {(multi || written) && <Button type="submit" variant="primary" size="sm" className="-my-0.75 -mr-1 animate-fade-in pointer-coarse:-my-1.5" disabled={!answer.length || answered}>Submit</Button>}
      </div>
    </form>
  );
}

const PLACES = {
  screen: { title: "Computer", icon: CursorInWindowIcon, open: "Open computer", how: "You do this in the browser on your bot’s computer, and stay signed in there. What you type goes to the site, not into this chat." },
  chrome: { title: "Chrome on your Mac", icon: ChromeIcon, open: "Open Chrome", how: "You do this in your bot’s own Chrome window on your Mac, and stay signed in there. What you type goes to the site, not into this chat." },
};
const SIDE_BY_SIDE = 2;

/** A question that waits for something the owner does in a browser of the bot's. */
function ComputerCard(props: QuestionProps) {
  const { question, context, options, multi, open, outcome, picked, answer, place, onOpen, elsewhere, onAnswer, onDismiss } = props;
  const { title, icon, open: label, how } = PLACES[place!];
  const few = !multi && options.length > 0 && options.length <= SIDE_BY_SIDE;
  const chosen = answer !== null && options.includes(answer);
  return (
    <>
      <CardHead
        mark={<Icon icon={icon} size={20} />}
        title={title}
        trail={open ? <CardClose label="Dismiss" disabled={picked !== null} onClick={onDismiss} />
          : <CardState good={chosen}>{chosen ? answer : outcome ?? "Answered"}</CardState>}
      />
      <div className="jr-markdown card-question"><RichText card>{question}</RichText></div>
      {(context || open) && <div className="jr-markdown text-14 text-ink-2"><RichText card>{context || how}</RichText></div>}
      {open && elsewhere && <p className="m-0 text-14 text-ink-2">Open this chat in the Bucky app on that Mac to go on.</p>}
      {open && (onOpen || few) && (
        <div className="flex flex-wrap gap-2 pt-0.5">
          {onOpen && <Button size="sm" variant="primary" icon={icon} onClick={onOpen}>{label}</Button>}
          {few && options.map((option) => <Button size="sm" key={option} disabled={picked !== null} onClick={() => onAnswer([option])}>{option}</Button>)}
        </div>
      )}
      {open && !few && <Answer {...props} />}
    </>
  );
}
