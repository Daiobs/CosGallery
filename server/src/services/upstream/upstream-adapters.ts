// Built-in adapter registration bootstrap (PR-3A registers ecytt only; PR-3B plugs Costuan in here).
import './ecytt-adapter.js';

export { EcyttUpstreamAdapter } from './ecytt-adapter.js';
export {
  getUpstreamAdapter,
  listRegisteredUpstreamAdapters,
  onUpstreamAdapterRegistryChanged,
  registerUpstreamAdapter,
  unregisterUpstreamAdapter
} from './upstream-adapter-registry.js';
export { WordPressJsonUpstreamAdapterBase } from './wordpress-json-adapter-base.js';
