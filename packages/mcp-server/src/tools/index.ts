import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { taskTools } from './tasks.js'
import { taskCommentTools } from './taskComments.js'
import { taskImportTools } from './taskImport.js'
import { ballTools } from './ball.js'
import { meetingTools } from './meetings.js'
import { reviewTools } from './reviews.js'
import { decisionTools } from './decisions.js'
import { minutesTaskifyTools } from './minutesTaskify.js'
import { minutesCompleteTools } from './minutesComplete.js'
import { milestoneTools } from './milestones.js'
import { spaceTools } from './spaces.js'
import { activityTools } from './activity.js'
import { clientTools } from './clients.js'
import { wikiTools } from './wiki.js'
import { minutesTools } from './minutes.js'
import { schedulingTools } from './scheduling.js'
import { fileTools } from './files.js'
import { voteTools } from './votes.js'
import { crmTools } from './crm.js'

export const allTools = [...taskTools, ...taskCommentTools, ...decisionTools, ...taskImportTools, ...ballTools, ...meetingTools, ...reviewTools, ...milestoneTools, ...spaceTools, ...activityTools, ...clientTools, ...wikiTools, ...minutesTools, ...minutesTaskifyTools, ...minutesCompleteTools, ...schedulingTools, ...fileTools, ...voteTools, ...crmTools]

/** MCP の tools/list が返す1件分の形 */
export interface ToolListEntry {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, { type: string; description: string }>
    required: string[]
  }
}

/**
 * tools/list の中身を作る。zod スキーマを JSON Schema に直す唯一の場所。
 *
 * isAllowed を渡すと、そのツールだけを返す（リモートMCPは許可リストで絞る）。
 * 呼び出し側でこの変換を書き直さないこと（形がずれると AI の引数が合わなくなる）。
 */
export function toolListPayload(isAllowed?: (name: string) => boolean): ToolListEntry[] {
  const tools = isAllowed ? allTools.filter((t) => isAllowed(t.name)) : allTools
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: 'object' as const,
      properties: Object.fromEntries(
        Object.entries(tool.inputSchema.shape).map(([key, schema]) => [
          key,
          {
            type: getZodType(schema),
            description: (schema as { description?: string }).description || '',
          },
        ])
      ),
      required: Object.entries(tool.inputSchema.shape)
        .filter(([, schema]) => !(schema as { isOptional?: () => boolean }).isOptional?.())
        .map(([key]) => key),
    },
  }))
}

export function registerTools(server: Server): void {
  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: toolListPayload() }
  })

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params

    const tool = allTools.find((t) => t.name === name)
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      }
    }

    try {
      const validatedArgs = tool.inputSchema.parse(args)
      const result = await tool.handler(validatedArgs as never)
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        content: [{ type: 'text', text: `Error: ${message}` }],
        isError: true,
      }
    }
  })
}

// Helper to get Zod schema type as JSON Schema type
function getZodType(schema: unknown): string {
  const schemaAny = schema as { _def?: { typeName?: string } }
  const typeName = schemaAny._def?.typeName
  switch (typeName) {
    case 'ZodString':
      return 'string'
    case 'ZodNumber':
      return 'number'
    case 'ZodBoolean':
      return 'boolean'
    case 'ZodArray':
      return 'array'
    case 'ZodRecord':
    case 'ZodObject':
      return 'object'
    case 'ZodEnum':
      return 'string'
    case 'ZodOptional':
      return getZodType((schemaAny._def as { innerType?: unknown }).innerType)
    case 'ZodDefault':
      return getZodType((schemaAny._def as { innerType?: unknown }).innerType)
    default:
      return 'string'
  }
}
