'use strict';

/*
 * Which form of the SitecoreAI commands this project's Sitecore CLI understands:
 *   'cloud'  dotnet sitecore cloud login / cloud project list   (CLI 5 and 6, most CLI 7 setups)
 *   'plain'  dotnet sitecore login / project list               (newer CLI releases without "cloud")
 * Kept in its own module so messages anywhere in the engine can name the right command.
 */
const forms = new Map(); // project root -> form
let lastForm = 'cloud';

function formFor(root) {
  return (root && forms.get(root)) || lastForm;
}
function rememberForm(root, form) {
  if (root) forms.set(root, form);
  lastForm = form;
}
function knownForm(root) {
  return forms.get(root) || null;
}
function cloudArgs(form, rest) {
  return form === 'plain' ? ['sitecore', ...rest] : ['sitecore', 'cloud', ...rest];
}

/** "dotnet sitecore cloud login" or "dotnet sitecore login", for messages and terminals. */
function loginCommand(root) {
  return formFor(root) === 'plain' ? 'dotnet sitecore login' : 'dotnet sitecore cloud login';
}
function logoutCommand(root) {
  return formFor(root) === 'plain' ? 'dotnet sitecore logout' : 'dotnet sitecore cloud logout';
}

module.exports = { formFor, rememberForm, knownForm, cloudArgs, loginCommand, logoutCommand };
