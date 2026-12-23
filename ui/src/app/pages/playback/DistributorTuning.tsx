// The Yamata Reactor section on the Playback page: the Usenet page's form, with only the numbers that do something.
import { useEffect, useState } from 'react';
import { YamataReactorTuningForm, type YamataTuningLoad } from '@/usenet/YamataReactorTuning';
import { loadUsenetEngineStatus, loadYamataTuning } from '@/usenet/yamataReactorApi';
import { NO_BACKEND_NAMED, isYamataReactorBackend } from '@/usenet/yamataReactorModel';

export function DistributorTuning() {
  const [tuning, setTuning] = useState<YamataTuningLoad>({ phase: 'loading' });
  useEffect(() => {
    let live = true;
    const load = async () => {
      const engine = await loadUsenetEngineStatus();
      if (!isYamataReactorBackend(engine)) throw new Error(engine.detail ?? NO_BACKEND_NAMED);
      const state = await loadYamataTuning();
      if (live) setTuning({ phase: 'ready', state });
    };
    load().catch((e: Error) => live && setTuning({ phase: 'failed', why: e.message }));
    return () => {
      live = false;
    };
  }, []);
  return (
    // The search box lands on the first control in its target, so there is no target before the form is there.
    <div data-search-target={tuning.phase === 'ready' ? 'distributor-tuning' : undefined}>
      <YamataReactorTuningForm load={tuning} onUpdated={(state) => setTuning({ phase: 'ready', state })} />
    </div>
  );
}
