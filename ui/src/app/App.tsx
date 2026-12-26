// Every page has its own address (React Router), so reload, Back and links work. The router is made by
// createBrowserRouter because only that one can hold a way off a page back until it is confirmed (useBlocker).
import { createBrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { Shell } from '@/shell/Shell';
import { RepairLineProvider } from '@/shell/repairLine';
import type { ReactNode } from 'react';
import { pages, setupSteps, type Page, type PageId } from '@/pages';
import { NotFoundPage } from '@/pages/Stub';
import { BiomesPage } from '@/pages/biomes/BiomesPage';
import { StatusPage } from '@/pages/status/StatusPage';
import { AuthProvider } from '@/auth/auth';
import { LoginNeeded } from '@/auth/CreateLogin';
import { NewestVersionProvider } from '@/version/newest';
import { Home } from '@/setup/Home';
import { CreateLoginStep } from '@/setup/CreateLogin';
import { ConnectStep } from '@/setup/Connect';
import { BiomeStep } from '@/setup/BiomeStep';
import { UsenetPage } from '@/usenet/UsenetPage';
import { PlaybackPage } from '@/pages/playback/PlaybackPage';
import { InstallPage } from '@/pages/install/InstallPage';
import { TryItStep } from '@/setup/TryIt';
import { AccountPage } from '@/pages/Account';
import { AddBiomePage, BiomePage } from '@/biome/QuestionsRoutes';
import { IndexersPage } from '@/pages/indexers/IndexersPage';

/** Links from up to Version 0.9.1 to "How the list looks" lead to its place on Playback, focused on the picker. */
const OLD_ENTRY_STYLE_HASHES = new Set(['entry-style', 'results-entry-style', 'how-the-list-looks']);
const ENTRY_STYLE_REDIRECT = <Navigate to="/playback" state={{ searchTarget: 'entry-style' }} replace />;

/** The address of the page Biomes replaced after Version 0.9.1, which bookmarks may still hold. */
function OldResults() {
  const location = useLocation();
  const hash = location.hash.replace(/^#/, '').toLowerCase();
  const target = (location.state as { searchTarget?: string } | null)?.searchTarget;
  if (OLD_ENTRY_STYLE_HASHES.has(hash) || target === 'results-entry-style') return ENTRY_STYLE_REDIRECT;
  return <Navigate to="/biomes" replace />;
}

/** Each page's component. */
const built: Record<PageId, (p: Page) => ReactNode> = {
  status: () => <StatusPage />,
  biomes: (p) => <BiomesPage page={p} />,
  usenet: () => <UsenetPage />,
  playback: (p) => <PlaybackPage page={p} />,
  install: () => <InstallPage />,
  account: () => <AccountPage />,
  indexers: () => <IndexersPage />,
};

/** Each setup step's component. */
const builtSteps: Record<string, () => React.JSX.Element> = {
  '/setup/login': CreateLoginStep,
  '/setup/connect': ConnectStep,
  '/setup/biome': BiomeStep,
  '/setup/try': TryItStep,
};

function Everything() {
  return (
    <AuthProvider>
      <NewestVersionProvider>
        <RepairLineProvider>
          <Shell>
            <LoginNeeded>
              <Routes>
                <Route path="/" element={<Home />} />
                {pages.map((p) => (
                  <Route key={p.path} path={p.path} element={built[p.id](p)} />
                ))}
                <Route path="/results" element={<OldResults />} />
                <Route path="/results/entry-style" element={ENTRY_STYLE_REDIRECT} />
                <Route path="/results/how-the-list-looks" element={ENTRY_STYLE_REDIRECT} />
                <Route path="/setup" element={<Navigate to={setupSteps[0].path} replace />} />
                {setupSteps.map((s) => {
                  const Step = builtSteps[s.path];
                  return <Route key={s.path} path={s.path} element={<Step />} />;
                })}
                <Route path="/biomes/new" element={<AddBiomePage />} />
                <Route path="/biomes/:id" element={<BiomePage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Routes>
            </LoginNeeded>
          </Shell>
        </RepairLineProvider>
      </NewestVersionProvider>
    </AuthProvider>
  );
}

const router = createBrowserRouter([{ path: '*', element: <Everything /> }]);
export const App = () => <RouterProvider router={router} />;
