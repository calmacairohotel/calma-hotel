/* Google Analytics 4 — paste your Measurement ID below (looks like G-ABC123XYZ9).
   While it is empty, nothing is loaded and no data is sent. */
(function () {
  var GA_ID = 'G-2RG50MT7C5';
  if (!GA_ID || !/^G-[A-Z0-9]+$/.test(GA_ID)) return;
  if (navigator.doNotTrack === '1') return;
  var s = document.createElement('script');
  s.async = true; s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
  document.head.appendChild(s);
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { dataLayer.push(arguments); };
  gtag('js', new Date());
  gtag('config', GA_ID, { anonymize_ip: true });
})();
