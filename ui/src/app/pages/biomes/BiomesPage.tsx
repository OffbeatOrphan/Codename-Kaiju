// The Biomes page: one card per Biome (BiomeCards.tsx) and Add. What a Biome plays is on its own page, /biomes/:id.
import { useEffect, useState, type ReactNode } from 'react';
import { CircleX } from 'lucide-react';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import type { Page } from '@/pages';
import { loadProfiles, type Profile } from '@/biome/profiles';
import { BiomeCards } from './BiomeCards';

export function BiomesPage({ page }: { page: Page }) {
  const { status } = useAuth();
  return (
    <div className="flex flex-col gap-6">
      <PageHead title={page.title} sub={page.summary} />
      {status === 'authenticated' ? (
        <Biomes />
      ) : status === 'loading' ? (
        <p className="m-0 text-text-muted" role="status">Loading…</p>
      ) : status === 'unreachable' ? (
        <Problem>Codename: Kaiju didn't answer. Check it is running, then reload the page.</Problem>
      ) : (
        <MainAndRail
          main={
            <Block title="Sign in first" note="Your Biomes show once you are signed in">
              <SignInForm />
            </Block>
          }
        />
      )}
    </div>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p className="m-0 inline-flex items-start gap-1.5 font-medium text-danger" role="alert">
      <CircleX aria-hidden size={16} strokeWidth={2.25} className="mt-[3px] shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function Biomes() {
  const [biomes, setBiomes] = useState<Profile[] | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    loadProfiles().then(
      (all) => live && setBiomes(all),
      (e: unknown) => live && setError((e as Error).message),
    );
    return () => {
      live = false;
    };
  }, []);
  if (error) return <Problem>Your Biomes could not be loaded: {error} Reload the page to try again.</Problem>;
  if (!biomes) return <p className="m-0 text-text-muted" role="status">Loading your Biomes…</p>;
  return (
    <MainAndRail
      main={
        <BiomeCards
          biomes={biomes}
          onChanged={(p) => setBiomes((all) => all && all.map((q) => (q.key === p.key ? p : q)))}
          onDeleted={(key) => setBiomes((all) => all && all.filter((q) => q.key !== key))}
        />
      }
    />
  );
}
