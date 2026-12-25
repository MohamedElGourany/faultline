import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Event } from "../protocol/event.ts";

/**
 * Events are mostly the same words. The dictionary holds the ones that occur in nearly every event, so that
 * compression does not have to learn them again each time. It consists of field names and invented values only: taking
 * a real event would compress better, but its content would then outlive the event.
 *
 * What was stored needs this exact text to be read again. A better one has to get a new number.
 */
const DICTIONARIES = [
  Buffer.from(
    [
      '"contexts":{"trace":{"trace_id":"","span_id":"","parent_span_id":""},"runtime":{"name":"node","version":"v22"},"runtime":{"name":"CPython","version":"3.12","build":"3.12 (main) [GCC]"},',
      '"app":{"app_start_time":"2026-01-01T00:00:00.000Z","app_memory":100000000,"free_memory":1000000000},"os":{"kernel_version":"","name":"Linux","version":""},"culture":{"locale":"en-US","timezone":"Europe/Berlin"},',
      '"device":{"boot_time":"2026-01-01T00:00:00.000Z","arch":"x64","memory_size":8000000000,"free_memory":4000000000,"processor_count":4,"cpu_description":"","processor_frequency":2000}},"extra":{"sys.argv":[]},',
      '"sdk":{"name":"sentry.python.flask","version":"3.1.0"},"sdk":{"name":"sentry.javascript.node","version":"11.29.0"},"sdk":{"name":"sentry.javascript.browser","version":"11.29.0"},"scripts":[],',
      '"request":{"headers":[["Host","localhost"],["User-Agent","Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"],["Accept","text/html,application/json,*/*"],["Accept-Language","en-US,en;q=0.9"],["Accept-Encoding","gzip, deflate, br, zstd"],["Connection","keep-alive"],["Content-Type","application/json"],["Content-Length","0"],["Referer","https://"],["Cookie","[removed]"],["Authorization","[removed]"]],"method":"GET","method":"POST","url":"https://","query":"","data":{}},',
      '"release":"1.0.0","environment":"production","transaction":"","serverName":"","logger":"","user":{"id":"","email":"@example.com","username":""},"tags":{},"level":"error","platform":"python","platform":"javascript","platform":"node",',
      '"breadcrumbs":[{"category":"fetch","level":"info","message":"","time":1790000000000,"data":{"method":"GET","url":"/api/","status_code":200,"http.request.method":"GET"}},{"category":"console","level":"error","message":"","time":1790000000000,"data":{"arguments":[],"logger":"console"}},{"category":"ui.click","level":"info","message":"body > div > button","time":1790000000000},{"category":"navigation","level":"info","message":"","time":1790000000000,"data":{"from":"/","to":"/"}},{"category":"http","level":"info","message":"","time":1790000000000},{"category":"query","level":"info","message":"SELECT  FROM  WHERE  = %s","time":1790000000000}],',
      '"exceptions":[{"type":"TypeError","value":"Cannot read properties of undefined (reading \'\')","type":"ValueError","type":"KeyError","type":"Error","value":"","frames":[{"file":"node:internal/process/task_queues","fn":"process.processTicksAndRejections","inApp":false,"module":"task_queues","line":105,"column":5},{"file":"flask/app.py","fn":"wsgi_app","inApp":false,"path":"/usr/lib/python3.12/site-packages/flask/app.py","module":"flask.app","line":1,"code":"","before":["","","","",""],"after":["","","","",""],"vars":{"self":"","request":"<Request>"}},',
      '{"file":"/node_modules/express/lib/router/layer.js","fn":"Layer.handleRequest","inApp":true,"module":"","line":1,"column":1,"code":"  const ","before":["  }","","    return ","function ","  if ("],"after":["  }","}","",""],"built":{"file":"https:///assets/index.js","fn":"","line":1,"column":1000}}],"synthetic":false,"handled":false,"handled":true}],"time":1790000000000',
    ].join(""),
  ),
];

/** The first byte says which dictionary was used. */
export function packEvent(event: Event): Buffer {
  const number = DICTIONARIES.length - 1;
  const packed = deflateRawSync(JSON.stringify(event), { dictionary: DICTIONARIES[number], level: 6 });
  return Buffer.concat([Buffer.from([number]), packed]);
}

export function unpackEvent(body: Uint8Array): Event {
  const dictionary = DICTIONARIES[body[0] ?? -1];
  if (!dictionary) throw new Error("the event was stored by a newer version");
  return JSON.parse(inflateRawSync(body.subarray(1), { dictionary }).toString()) as Event;
}
