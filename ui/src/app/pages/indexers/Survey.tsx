// The Survey's box on the Indexers page: one switch for the whole app. Left out while the setting can't be read.
import { useEffect, useState } from 'react';
import { Block, row } from '@/components/layout';
import { SavingSwitch } from '@/components/SavingSwitch';
import { getSurvey, saveSurvey } from './api';

export function SurveyBox() {
  const [on, setOn] = useState<boolean>();
  useEffect(() => {
    let here = true;
    void getSurvey().then((v) => here && setOn(v));
    return () => {
      here = false;
    };
  }, []);
  if (on === undefined) return null;
  return (
    <Block title="Searching" className="xl:col-start-2 xl:row-start-2">
      <div data-search-target="survey" className={row}>
        <SavingSwitch
          label="Survey"
          cost="A list asks one indexer at a time and stops at the first sure Source. While it is on, nothing plays or downloads."
          checked={on}
          save={async (next) => setOn(await saveSurvey(next))}
        />
      </div>
    </Block>
  );
}
