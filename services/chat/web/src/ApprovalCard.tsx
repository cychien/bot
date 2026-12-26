import { SecurityCheckIcon } from "@hugeicons/core-free-icons";
import { CardHead, CardState } from "./cardParts";
import { ButtonAnchor } from "./ui/button";
import { Icon } from "./ui/icon";

/** Something that spends the owner's money or reach waits for their word, which they give on the gateway's own page. */
export function ApprovalCard({ title, detail, machine, url, open, outcome }: { title: string; detail: string; machine: string; url: string | null; open: boolean; outcome: string | null }) {
  return (
    <>
      <CardHead mark={<Icon icon={SecurityCheckIcon} size={20} />} title={open ? "Needs your OK" : title} detail={open ? title : detail}
        trail={outcome && <CardState good={outcome === "Approved" || outcome === "Allowed"}>{outcome}</CardState>} />
      {open && detail && <p className="m-0 text-14 whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{detail}</p>}
      {open && <p className="m-0 text-13 text-ink-3 [overflow-wrap:anywhere]">Asked from {machine}</p>}
      {open && url && <ButtonAnchor size="sm" variant="primary" className="self-start" href={url} target="_blank" rel="noreferrer">Review</ButtonAnchor>}
    </>
  );
}
