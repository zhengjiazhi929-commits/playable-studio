using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace PlayableStudio.Editor
{
    internal sealed class McpEndpoint : IDisposable
    {
        const int Limit = 144 * 1024 * 1024;
        readonly HttpListener listener = new HttpListener();
        readonly string authority;
        readonly string key;
        readonly SynchronizationContext editor;
        readonly string[] names;
        readonly Func<string, JObject, JObject> invoke;
        int busy;

        internal McpEndpoint(int port, string key, SynchronizationContext editor,
            string[] names, Func<string, JObject, JObject> invoke)
        {
            authority = "127.0.0.1:" + port;
            this.key = key;
            this.editor = editor;
            this.names = names;
            this.invoke = invoke;
            listener.Prefixes.Add("http://" + authority + "/");
            try { listener.Start(); }
            catch { listener.Close(); throw; }
            _ = Task.Run(Listen);
        }

        public void Dispose() => listener.Close();

        async Task Listen()
        {
            try {
                while (listener.IsListening) {
                    var context = await listener.GetContextAsync();
                    _ = Serve(context);
                }
            }
            catch (ObjectDisposedException) { }
            catch (HttpListenerException) when (!listener.IsListening) { }
        }

        static async Task Respond(HttpListenerResponse response, int status, JToken body = null)
        {
            response.StatusCode = status;
            if (body == null) return;
            var buffer = Encoding.UTF8.GetBytes(body.ToString(Formatting.None));
            response.ContentType = "application/json";
            response.ContentLength64 = buffer.Length;
            await response.OutputStream.WriteAsync(buffer, 0, buffer.Length);
        }

        static async Task<string> ReadInput(HttpListenerRequest request)
        {
            using (var stream = new MemoryStream())
            {
                var block = new byte[65536];
                int count;
                while ((count = await request.InputStream.ReadAsync(block, 0, block.Length)) > 0)
                {
                    if (stream.Length + count > Limit) throw new InvalidDataException("请求过大。");
                    stream.Write(block, 0, count);
                }
                return Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length);
            }
        }

        async Task Serve(HttpListenerContext context)
        {
            var req = context.Request;
            var res = context.Response;
            JToken id = null;
            try
            {
                if (req.Headers["Host"] != authority || (req.Headers["Origin"] != null && req.Headers["Origin"] != "http://" + authority))
                { await Respond(res, 403); return; }
                if (!string.IsNullOrEmpty(key) && req.Headers["Authorization"] != "Bearer " + key)
                { await Respond(res, 401); return; }
                if (req.HttpMethod != "POST" || req.RawUrl != "/mcp" ||
                    !string.Equals(req.ContentType?.Split(';')[0].Trim(), "application/json", StringComparison.OrdinalIgnoreCase))
                { await Respond(res, 404); return; }
                if (req.ContentLength64 > Limit) { await Respond(res, 413); return; }
                var msg = JObject.Parse(await ReadInput(req));
                id = msg["id"];
                if ((string)msg["jsonrpc"] != "2.0") throw new ArgumentException("JSON-RPC 版本无效。");
                var rpc = new JObject { ["jsonrpc"] = "2.0", ["id"] = id };
                switch ((string)msg["method"])
                {
                    case "notifications/initialized": await Respond(res, 202); return;
                    case "initialize":
                        rpc["result"] = new JObject {
                            ["protocolVersion"] = "2025-03-26", ["capabilities"] = new JObject { ["tools"] = new JObject() },
                            ["serverInfo"] = new JObject { ["name"] = "unity-studio-bridge", ["version"] = "1.0.0" }
                        };
                        break;
                    case "tools/list":
                        rpc["result"] = new JObject { ["tools"] = new JArray(names.Select(n => new JObject {
                            ["name"] = n, ["inputSchema"] = new JObject { ["type"] = "object",
                                ["properties"] = new JObject { ["projectId"] = new JObject { ["type"] = "string" } },
                                ["required"] = new JArray("projectId") }
                        })) };
                        break;
                    case "tools/call":
                        try
                        {
                            if (Interlocked.CompareExchange(ref busy, 1, 0) != 0)
                                throw new SceneConflict("Unity 正在处理其他地编任务。");
                            JObject payload;
                            try
                            {
                                var done = new TaskCompletionSource<JObject>(TaskCreationOptions.RunContinuationsAsynchronously);
                                editor.Post(_ => {
                                    try {
                                        if (!listener.IsListening) throw new InvalidOperationException("Unity 桥接已停止。");
                                        done.TrySetResult(invoke((string)msg["params"]?["name"],
                                            msg["params"]?["arguments"] as JObject));
                                    }
                                    catch (Exception e) { done.TrySetException(e); }
                                }, null);
                                payload = await done.Task;
                            }
                            finally { Interlocked.Exchange(ref busy, 0); }
                            rpc["result"] = new JObject { ["content"] = new JArray(), ["structuredContent"] = payload };
                        }
                        catch (Exception e) {
                            rpc["result"] = new JObject { ["isError"] = true,
                                ["content"] = new JArray(new JObject { ["type"] = "text", ["text"] = e.Message }),
                                ["structuredContent"] = new JObject { ["code"] = e is SceneConflict ? "VERSION_CONFLICT" : "ENGINE_ERROR" } };
                        }
                        break;
                    default: rpc["error"] = new JObject { ["code"] = -32601, ["message"] = "Unknown method" }; break;
                }
                await Respond(res, 200, rpc);
            }
            catch (InvalidDataException) { await Respond(res, 413); }
            catch (Exception e) when (e is JsonException || e is ArgumentException) {
                await Respond(res, 400, new JObject { ["jsonrpc"] = "2.0", ["id"] = id,
                    ["error"] = new JObject { ["code"] = -32600, ["message"] = e.Message } });
            }
            catch (HttpListenerException) { }
            catch (IOException) { }
            finally { res.Close(); }
        }
    }
}
