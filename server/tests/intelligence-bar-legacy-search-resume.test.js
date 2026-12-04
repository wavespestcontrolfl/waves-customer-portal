const { stripLegacySearchBlocks, legacySearchReferencedNames, hasLegacySearchAndThinking, continuationError } = require('../services/intelligence-bar/tasks');

describe('legacy GATE_IB_TOOL_SEARCH checkpoint resume compatibility', () => {
  const ref = (tool_name) => ({ type: 'tool_reference', tool_name });
  const searchResult = (id, names) => ({
    type: 'tool_search_tool_result',
    tool_use_id: id,
    content: { type: 'tool_search_tool_search_result', tool_references: names.map(ref) },
  });

  test('strips server_tool_use, tool_search_tool_result, and tool_reference blocks cleanly without mutating input', () => {
    const input = [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: [
          { type: 'server_tool_use', id: 's1', name: 'tool_search_tool_bm25', input: { query: 'reviews' } },
          searchResult('s1', ['get_review_stats']),
          { type: 'tool_use', id: 't1', name: 'discover_capabilities', input: { query: 'reviews' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: [ref('get_review_stats'), ref('draft_review_reply')] }],
      },
    ];
    const snapshotBefore = JSON.stringify(input);

    const out = stripLegacySearchBlocks(input);

    expect(JSON.stringify(input)).toBe(snapshotBefore);
    expect(out[1].content).toEqual([{ type: 'tool_use', id: 't1', name: 'discover_capabilities', input: { query: 'reviews' } }]);
    expect(JSON.parse(out[2].content[0].content)).toEqual({
      status: 'capabilities_found',
      capabilities: [
        { id: 'get_review_stats', availability: 'loaded' },
        { id: 'draft_review_reply', availability: 'loaded' },
      ],
    });
  });

  test('drops empty search-only assistant turns and merges adjacent same-role messages', () => {
    const input = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [{ type: 'server_tool_use', id: 's1', name: 'tool_search_tool_bm25', input: { query: 'x' } }] },
      { role: 'user', content: 'second' },
    ];
    const out = stripLegacySearchBlocks(input);
    expect(out).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] },
    ]);
  });

  test('extracts legacy searched tool names cleanly', () => {
    const messages = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [searchResult('s1', ['a', 'b']), searchResult('s2', ['b', 'c'])] },
    ];
    expect(legacySearchReferencedNames(messages)).toEqual(['a', 'b', 'c']);
  });

  test('refuses to rewrite checkpoints containing both legacy search blocks and thinking blocks', () => {
    const checkpoint = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '...' }, { type: 'server_tool_use', id: 's1', name: 'tool_search_tool_bm25' }] },
    ];
    expect(hasLegacySearchAndThinking(checkpoint)).toBe(true);
    expect(stripLegacySearchBlocks(checkpoint)).toBe(checkpoint);
    expect(continuationError({ state: 'awaiting_approval', checkpoint }, [{ outcome: 'completed' }])).toEqual({
      error: expect.stringContaining('cannot be continued'),
      code: 'not_resumable',
    });
  });
});
