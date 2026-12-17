/**
 * Mounts an imported HTML template string into a container element
 * using a detached <template> node.
 */
export function mountTemplate(container: HTMLElement, html: string): void {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  container.replaceChildren(template.content);
}
