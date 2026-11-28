import { readFileSync } from 'node:fs';
import {
  hasStrategyAnswers,
  renderBrandStrategy,
} from '../src/strategy/strategy-export.markdown.js';
import type { ExportFact, ExportFactSource } from '../src/strategy/strategy-export.markdown.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import {
  buildDraftPackageContent,
  buildPackageContent,
  currentAnswers,
  sectionHasGaps,
  sectionRevisions,
} from '../src/strategy/strategy-package.rules.js';
import type { ReviewRecord } from '../src/strategy/strategy-package.rules.js';

const generatedAt = new Date('2026-11-25T10:20:30.000Z');
const publishedAt = new Date('2026-11-24T12:00:00.000Z');
const factId = (n: number) => '019a8f00-0000-7000-8000-00000000000' + String(n);
const fact = (n: number, overrides: Partial<ExportFact> = {}): ExportFact => ({
  id: factId(n),
  statement: 'Group classes are available.',
  type: 'offer',
  needs_recheck: false,
  status: 'confirmed',
  public_use: 'yes',
  condition: null,
  valid_from: null,
  valid_to: null,
  support_level: 'stated',
  ...overrides,
});

function matchesGolden(name: string, output: string) {
  const file = new URL('./fixtures/brand-strategy/' + name + '.md', import.meta.url);
  expect(output).toBe(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
}

it('exports a published package with readable answers, gaps and grouped facts', () => {
  const answers = currentAnswers(
    strategySections.flatMap(({ questions }) =>
      questions.map(({ id }) => ({
        questionId: id,
        revision: 1,
        state: 'decide_later',
        value: {},
      })),
    ),
  );
  const setAnswer = (id: string, value: Record<string, unknown>) =>
    answers.set(id, { questionId: id, revision: 2, state: 'answered', value });
  setAnswer('B1', { 'p.name.display': 'EL-OS Sport' });
  setAnswer('B2', {
    'p.offer.oneliner': 'Coaching for teams and athletes.',
    'p.geo': ['\u0085 \t\u2028\u2029\r', '\u0085    Cairo\r  ', ' Giza\u2028\u0085 '],
  });
  setAnswer('B3', {
    'p.offer.items': [
      { id: 'blank-draft-row' },
      {
        id: 'offer-row-id',
        name: 'Group coaching',
        description: 'Weekly coaching',
        status: 'live',
      },
      { id: 'beta-row-id', name: 'Mobility classes', description: 'Small groups', status: 'beta' },
    ],
  });
  setAnswer('2.1', { 's2.central_insight': 'Evening sessions fill first.' });
  setAnswer('2.2', {
    's2.opportunities': [{ id: 'opportunity-row-id', opportunity: 'Add an evening class' }],
  });
  setAnswer('2.3', { 's2.risks': [{ id: 'risk-row-id', risk: 'Limited coaching hours' }] });
  setAnswer('3.1', {
    's3.segments': [{ id: 'group-row-id', name: 'Local teams', description: 'Clubs' }],
  });
  setAnswer('3.2', {
    's3.segments': [
      { id: 'group-answer-id', segment: 'group-row-id', 'jobs.functional': 'Build endurance' },
    ],
  });
  setAnswer('5.2', { 's5.tone.dials': { humor: 0, formality: 35, respect: 100, enthusiasm: 70 } });
  setAnswer('6.2', {
    's6.logos': [{ id: 'logo-row-id', asset_id: 'private-asset-id', variant: 'primary' }],
  });
  const reviews = new Map<string, ReviewRecord>(
    strategySections
      .filter(({ id }) => id !== 'basics')
      .map((section) => [
        section.id,
        {
          id: 'private-review-id',
          sectionId: section.id,
          answerRevisions: sectionRevisions(section, answers),
          withGaps: sectionHasGaps(section, answers),
          createdAt: publishedAt,
        },
      ]),
  );
  const packaged = buildPackageContent(answers, reviews, new Map(), new Map());
  const facts = [
    fact(1),
    fact(2, {
      statement: 'Intro sessions are available to new members.',
      public_use: 'conditional',
      condition: 'By appointment only.',
      valid_from: '2025-12-01',
      valid_to: '2025-12-31',
      support_level: 'documented',
      needs_recheck: true,
    }),
    fact(3, {
      statement: 'Staff training begins next year.',
      public_use: 'internal',
      valid_from: '2027-01-01',
      type: 'date',
    }),
    { ...fact(4), type: 'price', statement: 'Legacy price entry' },
    fact(5, { statement: 'Drop-in membership is $100.' }),
    fact(6, { statement: 'The membership fee is 200 EGP.', type: 'number' }),
    fact(7, { statement: 'An unconfirmed claim.', status: 'unconfirmed' }),
    fact(8, { statement: 'The project stayed within its $10,000 budget.', type: 'number' }),
    fact(9, { statement: 'A session costs 750 per month.', type: 'policy' }),
    fact(10, { statement: 'Session memberships are offered.', type: 'offer' }),
    fact(11, { statement: 'The gym offers coaching.', condition: 'Pay 450 per hour.' }),
  ];
  const sources = new Map<string, ExportFactSource>([
    [
      factId(2),
      {
        file: 'Spring offers.pdf',
        version: 2,
        passageLabel: 'P3',
        page: 4,
        heading: 'Trial sessions',
        quote: 'Book in advance.\n1. Visit reception.',
      },
    ],
    [factId(10), { file: 'Memberships.pdf', version: 1, quote: '1,200 LE' }],
  ]);
  const input = {
    brandName: 'EL-OS',
    version: { number: 3, publishedAt },
    generatedAt,
    today: '2026-11-25',
    content: { ...packaged, facts },
    sources,
  };
  const output = renderBrandStrategy(input);
  matchesGolden('published', output);
  expect(renderBrandStrategy(input)).toBe(output);
  expect(output).not.toMatch(
    /private-|row-id|group-answer-id|Legacy price|\$100|200 EGP|unconfirmed/,
  );
});

it('exports a draft with escaped user text, a documented deferral and empty questions', () => {
  const hostile =
    '[visit](https://example.test) <script> **bold** &lt;img&gt; `code` www.example.test a@example.test';
  const answers = currentAnswers([
    {
      questionId: 'B2',
      revision: 1,
      state: 'answered',
      value: { 'p.offer.oneliner': '\u0085      ' + hostile + '\r\n# New heading\u2029' },
    },
    {
      questionId: '1.1',
      revision: 1,
      state: 'decide_later',
      value: { 's1.category.name': 'Unconfirmed category.' },
    },
    {
      questionId: '1.2',
      revision: 1,
      state: 'empty',
      value: { 's1.competitors': [{ id: 'partial-row-id', name: 'Candidate competitor' }] },
    },
  ]);
  const sources = new Map<string, ExportFactSource>([
    [
      factId(1),
      {
        file: '[source](https://example.test)',
        version: 1,
        quote:
          '\u0085    Quoted exactly.\u2028\t---\r    ![image](https://example.test)\u2029    > untrusted\u0085',
      },
    ],
  ]);
  const output = renderBrandStrategy({
    brandName: 'EL-OS\n# Forged title',
    version: null,
    generatedAt,
    today: '2026-11-25',
    content: {
      ...buildDraftPackageContent(answers, new Map(), new Map(), new Map()),
      facts: [fact(1, { statement: hostile })],
    },
    sources,
  });
  matchesGolden('draft', output);
  expect(output).not.toMatch(/^# (?:Forged title|New heading)|<script>|partial-row-id/m);
  expect(output).toContain('www.example.test a@example.test');
  expect(output.match(/^- \*\*1\.1\*\*/gm)).toHaveLength(1);
});

it('treats separator-only answers as empty and drops empty list rows', () => {
  const emptyText = '\u0085\u2028  \r\t\u2029';
  const content = buildDraftPackageContent(
    currentAnswers([
      {
        questionId: 'B2',
        revision: 1,
        state: 'answered',
        value: { 'p.offer.oneliner': emptyText, 'p.geo': [emptyText] },
      },
      {
        questionId: 'B3',
        revision: 1,
        state: 'answered',
        value: { 'p.offer.items': [{ id: 'draft', name: emptyText }] },
      },
    ]),
    new Map(),
    new Map(),
    new Map(),
  );
  expect(hasStrategyAnswers(content)).toBe(false);
  expect(
    renderBrandStrategy({
      brandName: 'EL-OS',
      version: null,
      generatedAt,
      today: '2026-11-25',
      content: { sections: content.sections, gaps: content.gaps },
    }),
  ).not.toMatch(/What you do and for whom:\*\*|^\s*(?:- ?|1\. ?)$/m);
});

it('shows all unanswered questions and supports snapshots that predate facts', () => {
  matchesGolden(
    'empty',
    renderBrandStrategy({
      brandName: 'EL-OS',
      version: null,
      generatedAt,
      today: '2026-11-25',
      content: { sections: [], gaps: [] },
    }),
  );
});

it('marks expiry against the workspace date, not the generation time', () => {
  const input = {
    brandName: 'EL-OS',
    version: null,
    generatedAt: new Date('2026-11-25T23:30:00Z'),
    content: { sections: [], gaps: [], facts: [fact(1, { valid_to: '2026-11-25' })] },
  };
  expect(renderBrandStrategy({ ...input, today: '2026-11-26' })).toContain('**Expired.**');
  expect(renderBrandStrategy({ ...input, today: '2026-11-25' })).not.toContain('**Expired.**');
});
