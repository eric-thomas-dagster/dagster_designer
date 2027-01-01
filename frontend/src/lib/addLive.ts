/** With Dagster+ open, adding a library component is a draft: asks where it goes, then opens its form. Nothing is installed on this computer. */
export const ADD_LIVE = 'designer:add-live';
export const addLive = (componentId: string) => window.dispatchEvent(new CustomEvent(ADD_LIVE, { detail: componentId }));
