import 'fake-indexeddb/auto';
import {describeAccessorConformance, type AccessorFactory} from '@etherfold/accessor/conformance';
import {createMemoryStateStore, type MemoryStateStoreOptions} from '../src/index.js';

/**
 * The memory store's accessor (`createMemoryStateStore`: `rowsAccessor` over the
 * reference store's rows) put through the suite every accessor must pass, so an
 * app reading its state over GraphQL gets SQLite's answers from it. It declares no
 * rows-examined bound: its rows are already in memory, so it never refuses one.
 * The GraphQL suites over it are in `@etherfold/graphql` (`conformance.test.ts`,
 * `both-backends.test.ts`, `pinned-to-a-hash.test.ts`).
 */
function factory(options: MemoryStateStoreOptions = {}): AccessorFactory {
	return async (declarations) => {
		const store = await createMemoryStateStore(declarations, options);
		await store.migrate();
		return {store, accessor: store.accessor()};
	};
}

await describeAccessorConformance('the memory store accessor, keeping everything', factory({retention: 'unbounded'}));
await describeAccessorConformance(
	'the memory store accessor, a 128-block window over a 64-block finality',
	factory({retention: {blocks: 128}, finalityDepth: 64}),
);
await describeAccessorConformance(
	'the memory store accessor, revert-only',
	factory({retention: 'revert-only', finalityDepth: 64}),
);
