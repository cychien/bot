import { GridViewIcon, Search01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import { Button } from "./button";
import { Input } from "./field";
import { Icon } from "./icon";
import { RowIcon } from "./panel";

export function BrowseButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <Button lead={<Icon icon={GridViewIcon} size={14} />} className="w-full not-first:mt-3" onClick={onClick} aria-haspopup="dialog">
      {children}
    </Button>
  );
}

type Entry = {
  id: string;
  name: string;
  publisher: string;
  icon: ReactNode;
  description: string;
  keywords?: string;
  action: ReactNode;
};

export function Catalog({ noun, entries }: { noun: string; entries: Entry[] }) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const matches = entries.filter((entry) => [entry.name, entry.description, entry.keywords].some((text) => text?.toLowerCase().includes(query)));

  return (
    <>
      <div className="relative">
        <Icon icon={Search01Icon} size={17} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3" />
        <Input type="search" placeholder={`Search ${noun}`} aria-label={`Search ${noun}`} className="pl-9" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <div className="grid max-h-[60dvh] grid-cols-1 gap-3 overflow-y-auto sm:grid-cols-2 md:grid-cols-3">
        {matches.map((entry) => (
          <article key={entry.id} className="grid min-w-0 grid-cols-[1fr_auto] items-center gap-2 rounded-[14px] border border-solid border-line p-4 sm:flex sm:flex-col sm:items-start sm:gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <RowIcon size="lg">{entry.icon}</RowIcon>
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <h3 className="m-0 text-14 leading-5 font-medium">{entry.name}</h3>
                <p className="m-0 text-12 leading-4 text-ink-3">By {entry.publisher}</p>
              </div>
            </div>
            <p className="col-span-full row-start-2 m-0 flex-1 text-13 leading-[1.5] text-ink-2">{entry.description}</p>
            {entry.action}
          </article>
        ))}
        {matches.length === 0 && <p role="status" className="col-span-full m-0 self-center py-16 text-center text-14 text-ink-3">No {noun} found</p>}
      </div>
    </>
  );
}
