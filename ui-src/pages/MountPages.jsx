import { pageSignal, settingsSearchSignal } from '../store/app-store.js';

export function MountPages() {
  const page = pageSignal.value;
  const hasSettingsSearch = Boolean(settingsSearchSignal.value.trim());
  return (
    <section
      id="extensions-page"
      class="page-panel page-scroll settings-embedded-page"
      aria-labelledby="extensions-title"
      hidden={page !== 'extensions' || hasSettingsSearch}
    />
  );
}
