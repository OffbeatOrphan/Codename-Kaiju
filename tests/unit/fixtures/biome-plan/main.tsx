// The page biome-plan-browser.test.ts opens: the settings app's own panel and styles, with a button that answers more.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './page.css';
import { notSetUp, type BiomeDraft } from '@/biome';
import { PlanPanel } from '@/biome/PlanPanel';

const answered: BiomeDraft = {
  ...notSetUp(), screenSharpness: '4k', screenColor: 'dv',
  languages: [['en'], ['es']], foreign: 'original', sharpness: [['4k']], source: [['remux'], ['web']], service: [['hmax']],
  color: [['dvHdr']], extras: [['hybrid'], ['imax']], maxGbPerHour: null, holdOn: 'best',
};

function Page() {
  const [answers, setAnswers] = useState(notSetUp());
  return (
    <main className="mx-auto max-w-[320px] py-4">
      <h1>The panel</h1>
      <button type="button" onClick={() => setAnswers(answered)}>
        Answer
      </button>
      <PlanPanel answers={answers} />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
