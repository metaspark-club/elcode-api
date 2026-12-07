import type { DesignLayerText } from '@elcode-org/contracts';
import { changedDesignText } from '../src/designs/final-approval.rules.js';
import { designBackground, designDocument, designPhotoId, designText } from './design-fixtures.js';

describe('changed text in a frozen design', () => {
  const background = designBackground(designPhotoId);
  const original = designText();
  const proposal = designDocument(undefined, [background, original]);

  it('ignores changes to styling and provenance when the text is unchanged', () => {
    const styled = { ...original, props: { ...original.props, font_size: 64 } };
    expect(changedDesignText(designDocument(undefined, [background, styled]), proposal)).toEqual(
      [],
    );
  });

  it('includes edited and added text by layer ID in document order', () => {
    const edited: DesignLayerText = {
      ...original,
      props: { ...original.props, text: 'Book now', lines: ['Book now'] },
    };
    const added = { ...original, id: 'extra' };
    expect(
      changedDesignText(designDocument(undefined, [background, edited, added]), proposal),
    ).toEqual([
      { layer_id: 'headline', text: 'Book now' },
      { layer_id: 'extra', text: original.props.text },
    ]);
  });

  it('requires acknowledgement of all current text if no proposal was applied', () => {
    expect(changedDesignText(proposal)).toEqual([
      { layer_id: 'headline', text: original.props.text },
    ]);
    expect(changedDesignText(designDocument(undefined, [background]), proposal)).toEqual([]);
  });
});
