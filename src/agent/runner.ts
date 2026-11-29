import type OpenAI from 'openai';
import { env } from '../env.js';
import { logger } from '../logger.js';
import type { Contact, Conversation, ConversationStore, HistoryMessage } from '../memory/store.js';
import type { AgentConfig } from '../config.js';
import type { MediaItem } from '../channels/types.js';
import { llm } from './llm.js';
import { buildSystemPrompt } from './prompt.js';
import { sanitizeReply } from './sanitize.js';
import { defaultTools, type Tool, type ToolContext } from './tools/index.js';
import { mostrarSeccion } from './tools/examples/mostrarSeccion.js';

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

export interface RunAgentInput {
  store: ConversationStore;
  conversation: Conversation;
  contact: Contact;
  userText: string | null;
  config: AgentConfig;
  tools?: Tool[];
  instruction?: string;
}

export interface AgentResult {
  reply: string | null;
  toolsUsed: string[];
  media: MediaItem[];
}

export async function runAgent(input: RunAgentInput): Promise<AgentResult> {
  const { store, conversation, contact, userText, config } = input;
  const tools = input.tools ?? defaultTools;

  if (userText) {
    await store.appendMessage(conversation.id, { role: 'user', content: userText });
  }

  const history = await store.getHistory(conversation.id, env.AGENT_HISTORY_LIMIT);

  const ctx: ToolContext = {
    contactId: contact.id,
    conversationId: conversation.id,
    contactName: contact.name,
    store,
    media: [],
    alreadySent: computeAlreadySent(history),
  };

  // Pedido genérico SIN ninguna pista de cuál línea de producto (desde que
  // CAIM también vende picadoras de verduras): preguntar, no asumir
  // incubadoras — bug reportado: un cliente buscando picadoras escribía
  // "info"/"catálogo" y se le mandaba igual el catálogo de incubadoras.
  if (userText && esPedidoAmbiguoDeProducto(userText)) {
    const saludo = contact.name ? `¡Hola, ${contact.name}!` : '¡Hola!';
    const reply = sanitizeReply(
      `${saludo} Vendemos incubadoras de huevos y también picadoras de verduras eléctricas. ¿Cuál le interesa?`,
    );
    await store.appendMessage(conversation.id, { role: 'assistant', content: reply, toolCalls: null });
    return { reply, toolsUsed: [], media: [] };
  }

  // Pedido de info totalmente genérico ("info", "catálogo", "qué modelos
  // tienen", sin ningún número ni pista de tamaño) QUE SÍ da alguna pista de
  // ser sobre incubadoras: el system_prompt ya le pide al modelo que acá
  // llame a mostrar_seccion("pequenos") y responda con un texto fijo, pero
  // en la práctica esa instrucción no siempre se sigue — alguna vez el
  // modelo termina mandando un solo modelo (ej. el más chico) en vez del
  // panorama completo. Para un pedido así de inequívoco no hace falta
  // depender del criterio del modelo: se resuelve acá mismo, siempre igual
  // (mismo texto y fotos que se le pide al modelo en el system_prompt, para
  // los casos que esto no llegue a interceptar).
  if (userText && esPedidoGenericoDeInfo(userText)) {
    const resultado = await mostrarSeccion.run({ seccion: 'pequenos' }, ctx);
    const toolCallId = 'auto-info-generica';
    await store.appendMessage(conversation.id, {
      role: 'assistant',
      content: null,
      toolCalls: [
        { id: toolCallId, type: 'function', function: { name: 'mostrar_seccion', arguments: '{"seccion":"pequenos"}' } },
      ],
    });
    await store.appendMessage(conversation.id, {
      role: 'tool',
      content: JSON.stringify(resultado),
      toolCallId,
    });

    // El catálogo de "pequeños" ya se mandó antes en esta conversación
    // (mostrarSeccion devuelve forzar_silencio) — no lo repetimos. Bug
    // reportado: un mensaje nuevo sin relación (ej. "¿y para ganso?") volvía
    // a disparar esta rama y reenviaba los ~20 archivos de nuevo.
    if ((resultado as { forzar_silencio?: boolean })?.forzar_silencio) {
      return { reply: null, toolsUsed: ['mostrar_seccion'], media: ctx.media };
    }

    const saludo = contact.name ? `¡Hola, ${contact.name}!` : '¡Hola!';
    const reply = sanitizeReply(
      `${saludo} Estos son nuestros modelos pequeños. También contamos con modelos de 192 y 256 huevos ` +
        'en la línea PIEDRA, y desde 120 huevos hasta 1056 huevos en los modelos de metal semi industriales. ' +
        'Dígame en cuál está interesado para darle más información.',
    );
    await store.appendMessage(conversation.id, { role: 'assistant', content: reply, toolCalls: null });
    return { reply, toolsUsed: ['mostrar_seccion'], media: ctx.media };
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt({ config, contactName: contact.name }) },
    ...pruneOrphanToolCalls(toChat(history)),
    ...(input.instruction ? [{ role: 'system' as const, content: input.instruction }] : []),
  ];

  const toolDefs = tools.map((t) => t.definition);
  const toolMap = new Map(tools.map((t) => [t.definition.function.name, t]));
  const toolsUsed: string[] = [];

  for (let i = 0; i < env.AGENT_MAX_TOOL_ITERATIONS; i++) {
    const completion = await llm.chat.completions.create({
      model: env.LLM_MODEL,
      messages,
      ...(toolDefs.length ? { tools: toolDefs } : {}),
      max_tokens: env.LLM_MAX_TOKENS,
      temperature: env.LLM_TEMPERATURE,
    });

    const choice = completion.choices[0];
    if (!choice) {
      logger.error({ completion }, 'el modelo no devolvió ninguna opción');
      return { reply: null, toolsUsed, media: ctx.media };
    }

    const message = choice.message;
    const toolCalls = message.tool_calls ?? [];

    await store.appendMessage(conversation.id, {
      role: 'assistant',
      content: message.content,
      toolCalls: toolCalls.length > 0 ? toolCalls : null,
    });
    messages.push(message as ChatMessage);

    if (toolCalls.length === 0) {
      const t = message.content?.trim();
      return { reply: t ? sanitizeReply(t) : null, toolsUsed, media: ctx.media };
    }

    let staySilentCalled = false;
    for (const call of toolCalls) {
      if (call.type !== 'function') continue;
      const name = call.function.name;
      toolsUsed.push(name);
      if (name === 'stay_silent') staySilentCalled = true;

      const result = await runTool(toolMap, name, call.function.arguments, ctx);
      const content = JSON.stringify(result);

      // mostrar_seccion se niega (forzar_silencio) si esa sección ya se
      // mandó antes en esta conversación — mismo criterio que stay_silent:
      // mejor silencio total que reenviar un catálogo entero (ej. el
      // cliente preguntó algo sin relación y el modelo quiso "reforzar"
      // mostrando el catálogo de nuevo).
      if ((result as { forzar_silencio?: boolean })?.forzar_silencio) staySilentCalled = true;

      await store.appendMessage(conversation.id, { role: 'tool', content, toolCallId: call.id });
      messages.push({ role: 'tool', tool_call_id: call.id, content });
    }

    // Silencio determinístico: stay_silent (ej. mensaje ajeno, soporte
    // técnico, derivar a asesor) siempre corta el turno sin texto, no
    // dejamos esto librado a que el modelo además recuerde no escribir nada.
    // mostrar_seccion (sea "pequenos", "piedra" o "metal") lleva un mensaje
    // de texto de presentación/cierre la PRIMERA vez — pero si esa sección
    // ya se había mandado antes en la conversación (forzar_silencio), corta
    // sin texto igual que stay_silent: no hay nada nuevo que presentar.
    if (staySilentCalled) {
      return { reply: null, toolsUsed, media: ctx.media };
    }
  }

  logger.warn({ conversationId: conversation.id, toolsUsed }, 'el agente agotó las iteraciones de herramientas');
  return { reply: null, toolsUsed, media: ctx.media };
}

/**
 * Detección de pedido de información totalmente genérico ("info", "me
 * pasan el catálogo", "qué modelos tienen", etc.), SIN ninguna pista real
 * de tamaño o modelo puntual.
 *
 * A propósito NO es una lista de frases exactas: un mensaje real de cliente
 * casi nunca es la frase pelada ("info"), siempre trae saludo, "porfa",
 * "quisiera", etc. — una lista de frases exactas se queda corta con la
 * variedad real y el pedido termina cayendo al criterio del LLM (que en la
 * práctica alguna vez termina llamando buscar_modelo con un número inventado
 * en vez de mostrar el panorama completo). Por eso se matchea por PALABRA
 * CLAVE: alcanza con que aparezca una palabra de intención de info/catálogo,
 * Y que no haya ningún número ni código de línea en el mensaje (eso sí es
 * una pista puntual, ahí no hay que interceptar — que siga el camino normal
 * con buscar_modelo).
 */
const LINEAS_CONOCIDAS = ['ovniplus', 'ovni', 'microplus', 'micro', 'hhd', 'rcaim', 'piedra', 'metal'];

function mencionaLinea(t: string): boolean {
  return LINEAS_CONOCIDAS.some((l) => new RegExp(`\\b${l}\\b`).test(t));
}

// "grande"/"industrial" hace que corresponda la sección PIEDRA (con texto de
// presentación, no en silencio) — no hay que interceptarlo acá como si fuera
// un pedido de "pequeños".
const PISTA_GRANDE = /\b(grande|grandes|industrial(es)?)\b/;

// Además de "info/catálogo/modelos", un pedido genérico muy común en la
// práctica es preguntar directamente por precio/cotización SIN mencionar
// ningún modelo puntual ("cuánto cuesta", "qué precios tienen", "cotización",
// "cuánto sale") — antes esto no matcheaba nada, caía al criterio del LLM, y
// el LLM alguna vez terminaba respondiendo con un solo modelo "adivinado" en
// vez del panorama completo (el bug reportado de "solo manda una foto").
const SENAL_INFO_GENERICA =
  /\b(info|informacion|catalogo|modelos?|incubadoras?|maquinas?|productos?|precios?|cotizacion(es)?|cotizar|cuesta[n]?|cuanto|vale[n]?|costo[s]?)\b/;

// Bug reportado: "cuanto" solo (sin "cuesta"/"vale"/"costo") hace falta para
// cubrir "¿cuánto sale?", pero esa misma palabra suelta también aparece en
// preguntas de seguimiento puntuales que NO son un pedido de catálogo — ej.
// "¿con cuánto de adelanto me la envían?" terminaba mandando el catálogo
// entero de nuevo en vez de la respuesta puntual. Estos temas (adelanto,
// envío, pago, garantía, horario, ubicación...) tienen su propia respuesta
// específica vía search_knowledge — nunca corresponde resolverlos mostrando
// el panorama completo de productos, los mencionen en el primer mensaje o
// en uno de seguimiento.
const PISTA_PREGUNTA_PUNTUAL =
  /\b(adelanto|flete|envio|envian|envia|demora|plazo|garantia|metodo(s)?|pago|direccion|ubicacion|horario|timbre|provincia|shalom)\b/;

// Desde que CAIM también vende picadoras de verduras (segunda línea de
// producto), un pedido de "info"/"catálogo" ya NO es sinónimo de
// incubadoras — podría ser sobre picadoras. Si el mensaje menciona
// "picadora" explícitamente, esto directamente no es un pedido genérico de
// incubadoras (lo maneja el flujo de picadora en el system_prompt). Si es
// genérico pero no menciona NADA de ninguna de las dos líneas, es ambiguo:
// hay que preguntar cuál, no asumir incubadoras (bug reportado: "alguien
// escribe buscando picadoras y le mandamos el catálogo de incubadoras").
const PICADORA_SIGNAL = /\bpicadora(s)?\b/;
const INCUBADORA_SIGNAL = /\b(incubadoras?|huevos?|gallinas?|patos?|pavos?|codorniz(ces)?|aves?)\b/;

// Bug real reportado: "mi incubadora no prende, me ayudan?" contiene la
// palabra "incubadora" (dispara SENAL_INFO_GENERICA) y no tiene número ni
// línea ni "grande" — así que terminaba mandando el catálogo completo de
// ventas a un cliente EXISTENTE pidiendo soporte, en vez de que la regla de
// "REGLA MÁS IMPORTANTE" (derivar_a_asesor + silencio) llegue siquiera a
// aplicarse — este chequeo determinístico corta el turno ANTES de que el
// LLM vea el mensaje. Un reclamo/pedido de soporte NUNCA es un pedido
// genérico de catálogo, lo mencionen o no de pasada.
const PISTA_SOPORTE =
  /\b(no prende|no enciende|no calienta|no gira|no funciona|no sirve|rompio|dejo de funcionar|ya no funciona|reparar|arreglar|repuesto(s)?)\b/;
// "malogr" como substring (no palabra completa): cubre "malogro",
// "malogrado/a(s)", "se malogró", etc. sin depender de la forma exacta.
const CONTIENE_MALOGRO = /malogr/;

function normalizarTexto(t: string): string {
  return t
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[¿?¡!.,]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
}

function esPedidoGenericoBase(t: string): boolean {
  if (/\d/.test(t)) return false;
  if (mencionaLinea(t)) return false;
  if (PISTA_GRANDE.test(t)) return false;
  if (PISTA_PREGUNTA_PUNTUAL.test(t)) return false;
  if (PICADORA_SIGNAL.test(t)) return false;
  if (PISTA_SOPORTE.test(t) || CONTIENE_MALOGRO.test(t)) return false;
  return SENAL_INFO_GENERICA.test(t);
}

/** Pedido genérico que SÍ da alguna pista de ser sobre incubadoras — acá
 * corresponde mostrar el catálogo de incubadoras como antes. */
export function esPedidoGenericoDeInfo(texto: string): boolean {
  const t = normalizarTexto(texto);
  return esPedidoGenericoBase(t) && INCUBADORA_SIGNAL.test(t);
}

/** Pedido genérico SIN ninguna pista de cuál de las dos líneas de producto
 * (incubadoras o picadoras) — hay que preguntar, no asumir. */
export function esPedidoAmbiguoDeProducto(texto: string): boolean {
  const t = normalizarTexto(texto);
  return esPedidoGenericoBase(t) && !INCUBADORA_SIGNAL.test(t);
}

/**
 * Mira el historial guardado y junta las keys que send_product_media y
 * mostrar_seccion ya mandaron en esta conversación (no solo en este turno).
 * Así una herramienta puede negarse a reenviar una secuencia larga (ej.
 * metodos_pago, o el panorama completo de "pequeños") que el cliente ya
 * recibió hace un par de mensajes — ej. si pregunta algo nuevo ("¿y para
 * ganso?") y eso hace que se vuelva a llamar a mostrar_seccion, no hay que
 * mandar los mismos 20 archivos de nuevo.
 *
 * Las secciones se guardan con el prefijo "seccion:" para no confundirse con
 * una product_key real de send_product_media.
 */
function computeAlreadySent(history: HistoryMessage[]): Set<string> {
  const keys = new Set<string>();
  for (const m of history) {
    if (m.role !== 'assistant' || !m.toolCalls) continue;
    for (const call of m.toolCalls as ToolCall[]) {
      if (call.type !== 'function') continue;
      try {
        if (call.function.name === 'send_product_media') {
          const args = JSON.parse(call.function.arguments) as { product_key?: string };
          if (args.product_key) keys.add(args.product_key);
        } else if (call.function.name === 'mostrar_seccion') {
          const args = JSON.parse(call.function.arguments) as { seccion?: string };
          if (args.seccion) keys.add(`seccion:${args.seccion}`);
        }
      } catch {
        // argumentos corruptos/viejos: los ignoramos, no es crítico.
      }
    }
  }
  // buscar_modelo es distinto: sus ARGUMENTOS (capacidad/código pedidos) no
  // dicen qué modelo(s) terminó mandando — eso solo está en su RESULTADO
  // ("opciones"), guardado en history como un mensaje role:'tool' aparte.
  // Bug reportado: un "nada menos?" de seguimiento volvía a llamar a
  // buscar_modelo para el mismo modelo y reenviaba sus fotos/videos de
  // nuevo. Por eso acá escaneamos los resultados de herramienta ya
  // guardados (no hace falta cruzar con el tool_call_id del pedido: solo
  // buscar_modelo devuelve un array "opciones" con objetos que tienen "key").
  for (const m of history) {
    if (m.role !== 'tool' || !m.content) continue;
    try {
      const resultado = JSON.parse(m.content) as { opciones?: Array<{ key?: string }> };
      if (!Array.isArray(resultado.opciones)) continue;
      for (const opcion of resultado.opciones) {
        if (typeof opcion.key === 'string') keys.add(opcion.key);
      }
    } catch {
      // resultado corrupto/viejo o no es JSON: lo ignoramos.
    }
  }
  return keys;
}

function toChat(history: HistoryMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of history) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content ?? '' });
    } else if (m.role === 'assistant') {
      const toolCalls = m.toolCalls as ToolCall[] | null | undefined;
      out.push({
        role: 'assistant',
        content: m.content ?? null,
        ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
      } as ChatMessage);
    } else if (m.role === 'tool' && m.toolCallId) {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content ?? '' });
    }
  }
  return out;
}

/**
 * Saca del historial cualquier mensaje assistant con tool_calls que no
 * tenga TODOS sus resultados guardados — en cualquier parte del historial,
 * no solo al final. Bug real encontrado: si el proceso se cae justo entre
 * guardar el mensaje assistant (con tool_calls) y terminar de guardar cada
 * resultado (runner.ts, el for de "for (const call of toolCalls)"), ese
 * mensaje queda huérfano a la mitad del historial — y el turno siguiente
 * agrega un mensaje nuevo DESPUÉS, así que ya no es el último mensaje. La
 * versión vieja de esta función solo miraba la cola, así que nunca lo
 * encontraba: esa conversación quedaba rota para siempre (OpenAI/Anthropic
 * rechazan cualquier transcript con un tool_call sin su resultado). Ahora
 * se escanea TODO el historial y se descarta el assistant huérfano junto
 * con los resultados parciales que sí llegó a guardar (si no, esos
 * resultados sueltos también romperían el formato).
 */
export function pruneOrphanToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const idsConResultado = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && typeof m.tool_call_id === 'string') idsConResultado.add(m.tool_call_id);
  }

  const idsADescartar = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !('tool_calls' in m) || !Array.isArray(m.tool_calls)) continue;
    const incompleto = m.tool_calls.some((c) => !idsConResultado.has(c.id));
    if (incompleto) for (const c of m.tool_calls) idsADescartar.add(c.id);
  }
  if (idsADescartar.size === 0) return messages;

  return messages.filter((m) => {
    if (m.role === 'assistant' && 'tool_calls' in m && Array.isArray(m.tool_calls)) {
      return !m.tool_calls.some((c) => idsADescartar.has(c.id));
    }
    if (m.role === 'tool' && typeof m.tool_call_id === 'string') {
      return !idsADescartar.has(m.tool_call_id);
    }
    return true;
  });
}

async function runTool(
  toolMap: Map<string, Tool>,
  name: string,
  argsJson: string,
  ctx: ToolContext,
): Promise<unknown> {
  const tool = toolMap.get(name);
  if (!tool) {
    logger.error({ name }, 'el modelo pidió una herramienta que no existe');
    return { error: `La herramienta ${name} no existe.` };
  }

  let args: Record<string, unknown>;
  try {
    args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
  } catch (err) {
    logger.error({ err, name, argsJson }, 'argumentos de herramienta con JSON inválido');
    return { error: 'Los argumentos no son JSON válido. Reintentá con el formato correcto.' };
  }

  try {
    return await tool.run(args, ctx);
  } catch (err) {
    logger.error({ err, name, args }, 'falló la ejecución de una herramienta');
    return { error: 'La herramienta falló. No se lo menciones al usuario; seguí la conversación con naturalidad.' };
  }
}
