// Built-in adapter registration bootstrap (PR-3A registers ecytt; PR-3B registers peer Costuan B2 adapter).
import './ecytt-adapter.js';
import './costuan-adapter.js';

export { CostuanUpstreamAdapter } from './costuan-adapter.js';
export { EcyttUpstreamAdapter } from './ecytt-adapter.js';
export {
  getUpstreamAdapter,
  listRegisteredUpstreamAdapters,
  onUpstreamAdapterRegistryChanged,
  registerUpstreamAdapter,
  unregisterUpstreamAdapter
} from './upstream-adapter-registry.js';
export { WordPressJsonUpstreamAdapterBase } from './wordpress-json-adapter-base.js';
