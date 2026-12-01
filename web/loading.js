// This tiny deferred classic script runs before the application's module graph.
// Choose once per page opening; reading, retries and polling keep that choice.
(() => {
  const image = document.getElementById('loading-illustration');
  const variant = Math.random() < .5 ? 'r08' : 'r12';
  image.dataset.variant = variant;
  image.src = `/assets/loading-${variant}.svg`;
})();
