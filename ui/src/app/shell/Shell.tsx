// The app shell: a 232px left sidebar (wordmark, the pages, a failing count beside Indexers, the
// version at the bottom) that folds into one bar with a Pages menu below 1024px; the content column with one max width
// (1120px) and one left edge on every page; the search box at its top.
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { pages, setupSteps } from '@/pages';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLinkItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SearchBox } from '@/search/SearchBox';
import { HelperBroken } from './HelperBroken';
import { Wordmark } from './Wordmark';
import { useVersion } from './useVersion';
import { PasswordReminder } from '@/auth/PasswordReminder';
import { VersionLine } from '@/version/VersionLine';
import { useFailingIndexers } from '@/indexers/failing';

interface Where {
  path: string;
  label: string;
  note?: string;
  warn?: boolean;
}

/** The sidebar's list: Setup (while a setup step is open) above the seven pages. */
function useNavList(failing: number): { list: Where[]; setup: Where | null } {
  const { pathname } = useLocation();
  const step = setupSteps.find((s) => pathname === s.path);
  const setup = step ? { path: step.path, label: 'Setup', note: `${step.n} of ${setupSteps.length}` } : null;
  const list = pages.map((p) => ({
    path: p.path,
    label: p.title,
    note: p.id === 'indexers' && failing > 0 ? `${failing} failing` : undefined,
    warn: true,
  }));
  return { list, setup };
}

function SideLink({ w }: { w: Where }) {
  return (
    <NavLink
      to={w.path}
      className={({ isActive }) =>
        cn(
          'relative flex min-h-9 items-center justify-between gap-3 rounded-sm px-3 text-[14px] no-underline',
          isActive
            ? 'bg-raised font-semibold text-text before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-full before:bg-accent'
            : 'font-medium text-text-muted hover:bg-raised hover:text-text',
        )
      }
    >
      {w.label}
      {w.note && <span className={cn('text-[13px] font-normal', w.warn ? 'text-warn' : 'text-text-muted')}>{w.note}</span>}
    </NavLink>
  );
}

function Sidebar({ failing, version }: { failing: number; version: string | null }) {
  const { list, setup } = useNavList(failing);
  return (
    <div className="hidden w-[232px] shrink-0 border-r border-border bg-surface lg:block">
      <aside className="sticky top-0 flex h-screen flex-col px-3 pt-5 pb-4" aria-label="Codename: Kaiju">
        <Link to="/status" className="mb-5 flex min-h-11 items-center self-start rounded-sm px-3 pt-1 text-text no-underline">
          <Wordmark size={30} />
          <span className="sr-only">Codename: Kaiju, Status</span>
        </Link>
        <nav aria-label="Pages" className="flex flex-col gap-0.5">
          {setup && (
            <>
              <SideLink w={setup} />
              <div role="separator" className="mx-3 my-2 h-px bg-border" />
            </>
          )}
          {list.map((w) => (
            <SideLink key={w.path} w={w} />
          ))}
        </nav>
        <div className="mt-auto border-t border-border px-3 pt-4 text-[13px] text-text-muted">
          <p className="m-0">
            Version <span className="tabular-nums">{version ?? '…'}</span>
          </p>
        </div>
      </aside>
    </div>
  );
}

function PhoneBar({ failing }: { failing: number }) {
  const { pathname } = useLocation();
  const { list, setup } = useNavList(failing);
  const current = [setup, ...list].find((w) => w && (pathname === w.path || pathname.startsWith(`${w.path}/`))) ?? null; // a Biome's own page is under Biomes
  return (
    <header className="flex items-center justify-between gap-4 border-b border-border bg-surface px-4 py-2 lg:hidden">
      <Link to="/status" className="flex min-h-11 items-center rounded-sm pt-1 text-text no-underline">
        <Wordmark size={28} />
        <span className="sr-only">Codename: Kaiju, Status</span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger aria-label={current ? `Pages, on ${current.label}` : 'Pages'}>
          {current?.label ?? 'Pages'}
          <ChevronDown aria-hidden size={16} />
        </DropdownMenuTrigger>
        <DropdownMenuContent aria-label="Pages">
          {setup && (
            <>
              <DropdownMenuLinkItem render={<Link to={setup.path} />} className="font-semibold">
                Setup <span className="text-[13px] font-normal text-text-muted">{setup.note}</span>
              </DropdownMenuLinkItem>
              <DropdownMenuSeparator />
            </>
          )}
          {list.map((w) => (
            <DropdownMenuLinkItem
              key={w.path}
              render={<Link to={w.path} aria-current={pathname === w.path ? 'page' : undefined} />}
              className={cn(pathname === w.path && 'font-semibold')}
            >
              {w.label}
              {pathname === w.path ? (
                <span className="text-[13px] font-normal text-text-muted">This page</span>
              ) : (
                w.note && <span className="text-[13px] font-normal text-warn">{w.note}</span>
              )}
            </DropdownMenuLinkItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}

/** The frame of every page, with the number of failing indexers beside Indexers. */
export function Shell({ children }: { children: ReactNode }) {
  const version = useVersion();
  const failing = useFailingIndexers();
  return (
    <div className="flex min-h-screen">
      <a
        href="#main"
        className="sr-only z-50 rounded-sm bg-surface px-3 py-2 font-semibold text-text focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <Sidebar failing={failing} version={version} />
      <div className="flex min-w-0 flex-1 flex-col">
        <PhoneBar failing={failing} />
        <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-6 px-4 pt-5 pb-28 sm:px-8 sm:pt-6">
          <VersionLine />
          <PasswordReminder />
          <HelperBroken />
          <div role="search" className="w-full sm:max-w-[420px]">
            <SearchBox />
          </div>
          <main id="main" tabIndex={-1} className="min-w-0 outline-none">
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
