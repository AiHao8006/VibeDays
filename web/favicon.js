const favicon = document.querySelector('link[rel="icon"]');
const browserTheme = window.matchMedia('(prefers-color-scheme: dark)');

function updateFavicon() {
  favicon.href = browserTheme.matches ? '/favicon-dark.svg' : '/favicon-light.svg';
}

browserTheme.addEventListener('change', updateFavicon);
updateFavicon();
