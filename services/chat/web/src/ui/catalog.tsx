import { Store01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import { IconButton } from "./button";
import { SearchInput } from "./field";

export function MarketplaceButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <IconButton icon={Store01Icon} iconSize={16} label={label} className="not-hover:text-ink-3/60" onClick={onClick} aria-haspopup="dialog" />;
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
      <SearchInput placeholder={`Search ${noun}`} aria-label={`Search ${noun}`} value={search} onChange={(e) => setSearch(e.target.value)} />
      <div className="-mx-4 -mt-1 -mb-4 grid max-h-[60dvh] grid-cols-1 gap-3 overflow-y-auto px-4 pt-1 pb-4 max-md:m-0 max-md:max-h-none max-md:overflow-visible max-md:p-0 sm:grid-cols-2 md:grid-cols-3">
        {matches.map((entry) => (
          <article key={entry.id} className="grid min-w-0 grid-cols-[1fr_auto] items-center gap-2 rounded-[14px] bg-white p-4 shadow-card sm:flex sm:flex-col sm:items-start sm:gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              {entry.icon}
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
