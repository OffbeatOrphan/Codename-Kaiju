// What is asked inside each of a Biome's questions.
import { useId, useState, type ReactNode } from 'react';
import { GB_PER_HOUR, LANGUAGES, LAST_RESORTS, type BiomeDraft, type Language } from '@/biome';
import { Button } from '@/components/form';
import { box } from '@/components/layout';
import { NeverSwitch, Tile } from '@/biome/parts';
import { Picker } from '@/biome/Picker';
import {
  COLOR_CHOICES, EXTRA_CHOICES, firstLimit, HOLD_ON_CHOICES, LANGUAGE_CHOICES, LAST_RESORT_CHOICES, limitTooSmallForRemux,
  SERVICE_CHOICES, SHARPNESS_CHOICES, SOURCE_CHOICES, wantsStreaming, type QuestionId,
} from '@/biome/questions';
import { languageWords, sizeWords } from '@/biome/words';

interface Props {
  answers: BiomeDraft;
  /** The answers that changed; one that was taken back is `undefined`. */
  change: (part: BiomeDraft) => void;
}

const HAPPY = 'Tap everything you’d be happy with. Codename: Kaiju finds the backups by itself.';
const ANY = 'Any is fine';

const Sub = ({ id, children }: { id?: string; children: ReactNode }) => (
  <h3 id={id} className="m-0 mt-1.5 text-[15px] leading-[22px] font-semibold">{children}</h3>
);

/** The browser's language first, then a few big ones; the others are in the menu. */
function usualLanguages(): Language[] {
  const mine = LANGUAGES.find((l) => l === navigator.language.split('-')[0]) ?? 'en';
  return [...new Set<Language>([mine, 'en', 'es', 'fr', 'de', 'it', 'pt', 'ja'])];
}

function Languages({ answers, change }: Props) {
  const id = useId();
  const [usual] = useState(usualLanguages);
  const several = (answers.languages?.length ?? 0) > 1;
  const first = languageWords(answers.languages ?? []);
  return (
    <>
      <Picker
        options={usual.map((l) => LANGUAGE_CHOICES.find((c) => c.value === l)!)}
        more={{ name: 'Another language', options: LANGUAGE_CHOICES.filter((c) => !usual.includes(c.value)) }}
        value={answers.languages ?? null}
        onChange={(v) => change({ languages: v ?? undefined })}
        hint="Tap your main language first, then your backups."
        look="words"
        inOrder
      />
      {!!answers.languages?.length && (
        <>
          <Sub id={id}>And movies and shows from another country?</Sub>
          <div role="group" aria-labelledby={id} className="grid grid-cols-2 gap-2 max-[620px]:grid-cols-1">
            <Tile
              name="Original language, with subtitles"
              about={several ? 'Subtitles in the first of your languages that’s there' : `Subtitles in ${first}`}
              on={answers.foreign === 'original'}
              onPress={() => change({ foreign: 'original' })}
            />
            <Tile
              name="Dubbed"
              about={several ? 'In the first of your languages that’s there' : `In ${first}`}
              on={answers.foreign === 'dubbed'}
              onPress={() => change({ foreign: 'dubbed' })}
            />
          </div>
          {answers.foreign === 'original' && (
            <div className={box}>
              <NeverSwitch name="Dubs" about="When there’s no copy in the original language" on={!!answers.dubs} onChange={(dubs) => change({ dubs })} />
            </div>
          )}
        </>
      )}
    </>
  );
}

function SourceAndService({ answers, change }: Props) {
  return (
    <>
      <Picker options={SOURCE_CHOICES} value={answers.source ?? null} onChange={(v) => change({ source: v ?? undefined })} any={ANY} hint={HAPPY} />
      {wantsStreaming(answers) && (
        <>
          <Sub>Which streaming service?</Sub>
          <Picker options={SERVICE_CHOICES} value={answers.service ?? null} onChange={(v) => change({ service: v ?? undefined })} any="Any service" look="words" />
        </>
      )}
    </>
  );
}

function Size({ answers, change }: Props) {
  const id = useId();
  const limit = answers.maxGbPerHour;
  return (
    <>
      <div role="group" aria-label="File size" className="grid grid-cols-2 gap-2 max-[620px]:grid-cols-1">
        <Tile name="No limit" about="The best copy, however big" on={limit === null} onPress={() => change({ maxGbPerHour: null })} />
        <Tile name="Set a limit" about="For slow internet, or to use less data" on={!!limit} onPress={() => !limit && change({ maxGbPerHour: firstLimit(answers) })} />
      </div>
      {!!limit && (
        <div className="rounded-sm border border-accent bg-raised p-3.5">
          <p className="font-display m-0 text-[17px] leading-6 font-bold">{sizeWords(limit)}</p>
          <p id={`${id}-each`} className="m-0 text-[13px] leading-[18px] text-text-muted">{limit} GB for each hour. Bigger ones wait behind the rest.</p>
          <input
            type="range"
            min={0}
            max={GB_PER_HOUR.length - 1}
            step={1}
            value={GB_PER_HOUR.indexOf(limit)}
            onChange={(e) => change({ maxGbPerHour: GB_PER_HOUR[+e.target.value] })}
            aria-label="The most a file may be"
            aria-valuetext={sizeWords(limit)}
            aria-describedby={`${id}-each`}
            className="mt-2 h-9 w-full cursor-pointer accent-accent"
          />
          <div aria-hidden className="flex justify-between text-[13px] text-text-muted">
            <span>Smaller files</span>
            <span>Bigger files</span>
          </div>
          <div role="status">
            {limitTooSmallForRemux(answers) && (
              <p className="m-0 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <span className="text-warn">Remux copies are usually bigger than this, so they’d wait behind the rest.</span>
                <Button kind="quiet" className="text-[13px] font-normal" onClick={() => change({ maxGbPerHour: null })}>Take the limit off</Button>
              </p>
            )}
          </div>
        </div>
      )}
    </>
  );
}

const NONE = Object.fromEntries(LAST_RESORTS.map((k) => [k, false])) as NonNullable<BiomeDraft['lastResort']>;

export function QuestionBody({ id, answers, change }: Props & { id: QuestionId }) {
  switch (id) {
    case 'languages': return <Languages answers={answers} change={change} />;
    case 'sharpness':
      return <Picker options={SHARPNESS_CHOICES} value={answers.sharpness ?? null} onChange={(v) => change({ sharpness: v ?? undefined })} any={ANY} hint={HAPPY} />;
    case 'source': return <SourceAndService answers={answers} change={change} />;
    case 'color': return <Picker options={COLOR_CHOICES} value={answers.color ?? null} onChange={(v) => change({ color: v ?? undefined })} any={ANY} hint={HAPPY} />;
    case 'extras':
      return <Picker options={EXTRA_CHOICES} value={answers.extras ?? null} onChange={(v) => change({ extras: v ?? undefined })} any="Nothing else" hint="Tap all you’d like. Nothing here is a must." together />;
    case 'maxGbPerHour': return <Size answers={answers} change={change} />;
    case 'lastResort': {
      const now = answers.lastResort ?? NONE;
      return (
        <div className={box}>
          {LAST_RESORT_CHOICES.map((c) => (
            <NeverSwitch key={c.value} name={c.name} about={c.about ?? ''} on={now[c.value]} onChange={(on) => change({ lastResort: { ...now, [c.value]: on } })} />
          ))}
        </div>
      );
    }
    case 'holdOn':
      return (
        <div role="group" aria-label="What matters most" className="grid gap-2">
          {HOLD_ON_CHOICES.map((c) => <Tile key={c.value} name={c.name} about={c.about} on={answers.holdOn === c.value} onPress={() => change({ holdOn: c.value })} />)}
        </div>
      );
  }
}
