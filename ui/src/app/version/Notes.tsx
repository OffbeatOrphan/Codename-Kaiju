// A Version's notes. They are not signed, so they are text and never a page's code: React writes every piece as
// text, and no link, picture or tag in them becomes one. The marks GitHub's page would not show are left out (headings,
// bullets, bold, code, remarks, folds), and so is what a person who already has Codename: Kaiju does not need: the sections
// What you need and Install, the folded list of every pull request, and a first heading that repeats the title.
import { useState } from 'react';
import { Button } from '@/components/form';
import { Dialog } from '@/components/Dialog';
import type { Newest } from './newest';

const plain = (s: string) => s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');

/** The sections a person who already has Codename: Kaiju does not need. */
const LEFT_OUT = /^(what you need|install)$/i;

interface Piece {
  as: 'head' | 'bullet' | 'text';
  text: string;
}

/** The notes' lines as text, without the LEFT_OUT sections and the folded list of every pull request. */
function pieces(notes: string): Piece[] {
  const out: Piece[] = [];
  let code = false; // between ``` lines, where # starts no heading
  let leftOut = 0; // the level of the heading whose section is being left out
  let pullRequests = false;
  for (const l of notes.replace(/<!--[\s\S]*?-->/g, '').replace(/^<details>\s*<summary>/gm, '<details><summary>').split(/\r?\n/)) {
    if (/^\s*```\w*\s*$/.test(l)) {
      code = !code;
      continue;
    }
    const fold = code ? null : /^<details><summary>(.*)<\/summary>\s*$/.exec(l);
    const head = code ? null : /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(l);
    if (!code && l.trim() === '</details>') {
      pullRequests = false;
      continue;
    }
    if (fold && /^every pull request\b/i.test(fold[1])) pullRequests = true;
    if (head && !pullRequests && (!leftOut || head[1].length <= leftOut)) leftOut = LEFT_OUT.test(plain(head[2])) ? head[1].length : 0;
    if (leftOut || pullRequests || !l.trim()) continue;
    const bullet = code ? null : /^\s*[-*]\s+(.*)$/.exec(l);
    if (head || fold) out.push({ as: 'head', text: plain(head?.[2] ?? fold![1]) });
    else if (bullet) out.push({ as: 'bullet', text: plain(bullet[1]) });
    else out.push({ as: 'text', text: code ? l : plain(l) });
  }
  // The notes open with the Version's name, which the dialog's title already says.
  return out[0]?.as === 'head' && /^Codename: Kaiju \d/.test(out[0].text) ? out.slice(1) : out;
}

function Notes({ text }: { text: string }) {
  const shown = pieces(text);
  if (shown.length === 0) return <p className="m-0">This Version came without notes.</p>;
  return (
    // Takes focus, so the keyboard scrolls long notes.
    <div role="group" aria-label="Notes" tabIndex={0} className="flex flex-col gap-2 [overflow-wrap:anywhere]">
      {shown.map((p, i) => {
        if (p.as === 'head') return <h3 key={i} className="m-0 mt-3 text-[14px] leading-5 font-bold first:mt-0">{p.text}</h3>;
        if (p.as === 'text') return <p key={i} className="m-0">{p.text}</p>;
        return (
          <p key={i} className="m-0 flex gap-2">
            <span aria-hidden>•</span>
            <span className="min-w-0">{p.text}</span>
          </p>
        );
      })}
    </div>
  );
}

/** "What changed": the notes in a dialog over the page. */
export function WhatChanged({ newest }: { newest: Newest }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button kind="quiet" onClick={() => setOpen(true)}>
        What changed
      </Button>
      <Dialog wide open={open} onClose={() => setOpen(false)} title={`What changed in Codename: Kaiju ${newest.version}`}>
        <Notes text={newest.notes} />
      </Dialog>
    </>
  );
}
