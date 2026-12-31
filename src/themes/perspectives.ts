// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

import type { SkinConfig } from '../skins/types'

type Bar = SkinConfig['bottomBar']

/** Each theme supplies its own day and night swatches. Semantic assignments
 * are shared by the legend, shape markers, pinned labels and connections. */
export function perspectiveBar(
  colors: [string, string, string, string, string, string, string, string],
  indicator: NonNullable<Bar['indicator']>,
  cornerRadius: number,
  height = 4,
): Bar {
  const [gold, aqua, red, green, violet, orange, blue, neutral] = colors
  return {
    height, opacity: 1, cornerRadius, indicator,
    tagColorMode: 'theme', tagColors: colors, categoryColors: colors,
    status: { live: green, draft: neutral, down: red, unstable: orange },
    technology: {
      React: aqua, 'Node.js': green, 'Socket.io': neutral, 'Firebase Auth': gold,
      S3: orange, PostgreSQL: violet, Redis: red, 'Pub/Sub': blue, Go: aqua, 'Cloud Scheduler': gold,
      Elasticsearch: gold, Angular: red, 'Microsoft SharePoint': aqua,
      'Amazon Simple Queue Service (SQS)': orange, 'Amazon EventBridge': blue, 'AWS Step Functions': violet,
    },
  }
}
