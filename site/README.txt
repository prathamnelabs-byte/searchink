SearchInk — website (rebuilt)
=============================

Files
  index.html          the page
  css/site.css        layout and components
  css/fonts.css       Inter + Plus Jakarta Sans, self-hosted
  js/site.js          nav, tabs, reveal, demo dialog
  assets/logo/        the mark
  assets/images/      three screenshots of the current build
  assets/video/       the 0:59 recording
  assets/docs/        the combined test report (PDF)

Deploy (Netlify)
  1. npm i -g netlify-cli
  2. netlify login
  3. cd into this folder
  4. netlify link            # choose the existing searchink.in site
  5. netlify deploy --dir=. --prod

  Or: app.netlify.com -> your site -> Deploys -> drag this whole folder onto the page.

Notes
  - The demo request form uses Netlify Forms (name="demo-request"). Netlify
    registers it during deploy; submissions appear under Forms in the dashboard.
  - No build step, no dependencies, no third-party requests at runtime.
