import assert from "node:assert/strict";
import test from "node:test";
import { parseRssItems } from "../tools/stage1/retrieval_step.mjs";

test("parseRssItems extracts ScienceDirect Publication date from description when pubDate is absent", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>ScienceDirect Publication: Environmental Pollution</title>
    <item>
      <title>Microplastics in urban runoff</title>
      <link>https://www.sciencedirect.com/science/article/pii/S026974912600001X</link>
      <guid>https://www.sciencedirect.com/science/article/pii/S026974912600001X</guid>
      <description><![CDATA[<p>Publication date: 1 February 2027</p><p><b>Source:</b> Environmental Pollution, Volume 390</p><p>Author(s): Alice Zhang, Bob Li</p>]]></description>
    </item>
    <item>
      <title>Month-only publication date item</title>
      <link>https://www.sciencedirect.com/science/article/pii/S026974912600002Y</link>
      <description><![CDATA[<p>Publication date: March 2027</p><p><b>Source:</b> Environmental Pollution</p>]]></description>
    </item>
    <item>
      <title>Available online fallback item</title>
      <link>https://www.sciencedirect.com/science/article/pii/S026974912600003Z</link>
      <description><![CDATA[<p>Available online 15 January 2027</p><p><b>Source:</b> Environmental Pollution</p>]]></description>
    </item>
    <item>
      <title>Explicit pubDate takes precedence</title>
      <link>https://www.sciencedirect.com/science/article/pii/S026974912600004W</link>
      <pubDate>Mon, 04 Jan 2027 00:00:00 GMT</pubDate>
      <description><![CDATA[<p>Publication date: 1 February 2027</p>]]></description>
    </item>
  </channel>
</rss>`;

  const items = parseRssItems(xml, "https://rss.sciencedirect.com/publication/science/02697491", {
    publicationTitle: "Environmental Pollution",
  });
  assert.equal(items.length, 4);
  assert.equal(items[0].pubdate, "2027-02-01");
  assert.equal(items[1].pubdate, "2027-03");
  assert.equal(items[2].pubdate, "2027-01-15");
  assert.equal(items[3].pubdate, "Mon, 04 Jan 2027 00:00:00 GMT");
});
