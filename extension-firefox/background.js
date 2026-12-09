const api = typeof browser !== 'undefined' ? browser : chrome;

api.action.onClicked.addListener(() => {
  if (api.sidebarAction && api.sidebarAction.open) {
    try {
      api.sidebarAction.open();
      return;
    } catch (_) {}
  }
  api.tabs.create({ url: api.runtime.getURL('panel.html') });
});
