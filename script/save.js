const moment = require('moment');
require('moment-timezone');
const path = require('path');
const { readFileSync } = require('fs');
const fsPromises = require('fs/promises');
const { Builder } = require('xml2js');
const { DATA_BASE_URL, TEMPLATE_BASE_URL } = require('./base');

const dateTime = moment().tz('GMT').format('ddd, DD MMM YYYY HH:mm:ss [GMT]');
const templateObj = JSON.parse(
  readFileSync(path.resolve(__dirname, TEMPLATE_BASE_URL, 'template.json'), 'utf8')
);
const xmlBuilder = new Builder({ headless: true });
const dirPromises = new Map();

function ensureDir(dirPath) {
  let promise = dirPromises.get(dirPath);
  if (!promise) {
    promise = fsPromises.mkdir(dirPath, { recursive: true });
    dirPromises.set(dirPath, promise);
  }
  return promise;
}

function applyTemplate(str, replacements) {
  let result = str;
  for (const [key, value] of Object.entries(replacements)) {
    result = result.replaceAll(key, value);
  }
  return result;
}

async function save(data, since = 'daily', language = 'all') {
  const dirPath = path.resolve(__dirname, DATA_BASE_URL + since);
  await ensureDir(dirPath);

  const json = generationJson(data, since, language);
  const rss = JsonToRss(json);

  await Promise.all([
    fsPromises.writeFile(
      path.resolve(dirPath, `${language}.json`),
      JSON.stringify(json, null, 2),
      'utf-8'
    ),
    fsPromises.writeFile(
      path.resolve(dirPath, `${language}.xml`),
      rss,
      'utf-8'
    )
  ]);
}

function generationJson(data, since = 'daily', language = 'all') {
  const replacements = {
    '{{language}}': language.replace(/^./, match => match.toUpperCase()),
    '{{since}}': since.replace(/^./, match => match.toUpperCase()),
    '{{pubDate}}': dateTime
  };

  return {
    ...templateObj,
    title: applyTemplate(templateObj.title, replacements),
    description: applyTemplate(templateObj.description, replacements),
    pubDate: applyTemplate(templateObj.pubDate, replacements),
    items: data
  };
}

function JsonToRss(json) {
  const rssFeed = {
    rss: {
      $: { version: '2.0' },
      channel: {
        title: json.title,
        link: json.link,
        description: json.description,
        pubDate: json.pubDate,
        item: json.items.map(item => ({
          title: item.title,
          link: item.url,
          description: item.description,
          // pubDate: json.pubDate,
          guid: item.url,
          language: item.language,
          languageColor: item.languageColor,
          stars: item.stars,
          forks: item.forks,
          addStars: item.addStars,
          contributors: {
            contributor: item.contributors.map(contributor => ({
              avatar: contributor.avatar,
              name: contributor.name,
              url: contributor.url
            }))
          }
        }))
      }
    }
  };

  return xmlBuilder.buildObject(rssFeed);
}

module.exports = {
  save
};
