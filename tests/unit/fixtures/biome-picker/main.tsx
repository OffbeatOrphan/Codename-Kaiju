// The page biome-picker-browser.test.ts opens: the settings app's own Picker and styles, asked the four ways the
// questions ask it. ?ask= picks one of them; ?tall puts room above and below, for a page that scrolls.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './page.css';
import { Picker, type PickerProps } from '@/biome/Picker';
import type { Choice, Levels } from '@/biome/levels';

const c = (value: string, name: string, about?: string): Choice<string> => ({ value, name, about });
const asks: Record<string, Omit<PickerProps<string>, 'value' | 'onChange'>> = {
  sharpness: {
    options: [c('4k', '4K', 'The sharpest'), c('1080p', '1080p', 'Sharp, and smaller files'), c('720p', '720p', 'Fine on a small screen')],
    any: 'Any is fine',
    hint: 'Tap everything you’d be happy with.',
  },
  extras: {
    options: [c('hybrid', 'Hybrid', 'The best parts of several sources'), c('imax', 'IMAX', 'The taller picture'), c('atmos', 'Atmos sound', 'For a soundbar or receiver that has it')],
    any: 'Nothing else',
    together: true,
  },
  service: { options: [c('hmax', 'HBO Max'), c('nf', 'Netflix'), c('hulu', 'Hulu')], any: 'Any service', look: 'words' },
  languages: {
    options: [c('en', 'English'), c('es', 'Spanish'), c('ja', 'Japanese')],
    more: { name: 'Another language', options: [c('nl', 'Dutch'), c('pl', 'Polish')] },
    look: 'words',
    inOrder: true,
    hint: 'Tap your main language first, then your backups.',
  },
};

const query = new URLSearchParams(location.search);

function Page() {
  const [value, setValue] = useState<Levels<string> | null>(null);
  const room = query.has('tall') ? <div className="h-[1500px]" /> : null;
  return (
    <main className="mx-auto max-w-[640px] p-4">
      <h1>The picker</h1>
      {room}
      <Picker {...asks[query.get('ask') ?? 'sharpness']} value={value} onChange={setValue} />
      <pre data-testid="answer">{JSON.stringify(value)}</pre>
      {room}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
