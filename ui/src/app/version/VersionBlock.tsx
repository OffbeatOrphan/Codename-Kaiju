// The Account page's Version part: the Version Codename: Kaiju runs, and the newer one with its notes, also
// after Not now; Check now; Go back to the Version before; and how the last update went.
import { Block } from '@/components/layout';
import { useVersion } from '@/shell/useVersion';
import { CheckNow } from './CheckNow';
import { useNewestVersion } from './newest';
import { WhatChanged } from './Notes';
import { GoBack, UpdateNow } from './VersionLine';

/** "6 December, 21:40" of this browser's clock. */
const when = (at: string) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

export function VersionBlock() {
  const running = useVersion();
  const { newest, update, last } = useNewestVersion();
  return (
    <Block title="Version">
      <div data-search-target="version" className="flex flex-col gap-4 p-4">
        <p className="m-0">Codename: Kaiju runs {running ?? '…'}</p>
        {newest && (
          <div className="flex flex-col gap-2">
            <p className="m-0 font-semibold">Codename: Kaiju {newest.version} is out</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <WhatChanged newest={newest} />
              {/* While the line shows, its Update now is the page's strong one. */}
              <UpdateNow kind={newest.line && !update ? 'secondary' : 'primary'} />
            </div>
          </div>
        )}
        <CheckNow when={when} />
        <GoBack running={running} />
        <p className="m-0 text-text-muted">
          A copy or backup of Codename: Kaiju's folder, the ones the updates make too, holds all the logins. Keep it as private as the folder itself.
        </p>
        {last && (
          <div className="flex flex-col gap-1 text-text-muted [overflow-wrap:anywhere]">
            <p className="m-0">
              Last update{Date.parse(last.at) ? `, ${when(last.at)}` : ''}: {last.words}
            </p>
            {last.failed && <p className="m-0">What failed: {last.failed}</p>}
          </div>
        )}
      </div>
    </Block>
  );
}
