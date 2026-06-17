const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const crypto = require('crypto');
const { z } = require('zod');
require('dotenv').config();

// MCP SDK imports for Streamable HTTP transport
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { isInitializeRequest, CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const app = express();
const PORT = process.env.PORT || 5001;

// Primary Nitter instance from environment, with fallback list
const PRIMARY_NITTER_INSTANCE = process.env.NITTER_INSTANCE || 'nitter.poast.org';
const XQUIK_API_KEY = process.env.XQUIK_API_KEY || '';
const XQUIK_API_BASE_URL = (process.env.XQUIK_API_BASE_URL || 'https://xquik.com').replace(/\/+$/, '');

// List of Nitter instances to try (in order of preference)
const NITTER_INSTANCES = [
  PRIMARY_NITTER_INSTANCE,
  'xcancel.com',
  'nitter.privacydev.net',
  'nitter.lucabased.xyz',
  'nitter.woodland.cafe'
].filter((v, i, a) => a.indexOf(v) === i); // Remove duplicates

// For backwards compatibility
const NITTER_INSTANCE = PRIMARY_NITTER_INSTANCE;

// Middleware
app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan('combined'));

/**
 * Transform X/Twitter URL to Nitter URL
 * @param {string} url - Original X/Twitter URL
 * @param {string} [instance] - Optional Nitter instance to use (defaults to PRIMARY_NITTER_INSTANCE)
 * @returns {string} - Transformed Nitter URL
 */
function transformToNitter(url, instance = PRIMARY_NITTER_INSTANCE) {
  try {
    const urlObj = new URL(url);

    // Check if it's a Twitter/X URL
    if (!urlObj.hostname.includes('twitter.com') && !urlObj.hostname.includes('x.com')) {
      throw new Error('Not a valid Twitter/X URL');
    }

    // Replace hostname with Nitter instance
    urlObj.hostname = instance;

    return urlObj.toString();
  } catch (error) {
    throw new Error(`URL transformation failed: ${error.message}`);
  }
}

/**
 * Parse tweet content from Nitter HTML
 * @param {string} html - HTML content from Nitter
 * @returns {object} - Parsed tweet data
 */
function parseTweetContent(html) {
  const $ = cheerio.load(html);
  
  // Extract tweet content
  const tweetText = $('.tweet-content').first().text().trim();
  const author = $('.fullname').first().text().trim();
  const username = $('.username').first().text().trim();
  const timestamp = $('.tweet-date a').first().attr('title') || '';
  const stats = {
    replies: $('.icon-comment').parent().text().trim() || '0',
    retweets: $('.icon-retweet').parent().text().trim() || '0',
    likes: $('.icon-heart').parent().text().trim() || '0'
  };
  
  // Extract media URLs if present
  const mediaUrls = [];
  $('.attachment.image img').each((i, elem) => {
    const src = $(elem).attr('src');
    if (src) {
      mediaUrls.push(`https://${NITTER_INSTANCE}${src}`);
    }
  });
  
  return {
    text: tweetText,
    author: author,
    username: username,
    timestamp: timestamp,
    stats: stats,
    media: mediaUrls,
    hasContent: tweetText.length > 0
  };
}

// Browser-like headers for requests
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1'
};

/**
 * Fetch tweet content from a single Nitter instance
 * @param {string} nitterUrl - Nitter URL to fetch
 * @returns {object} - Fetched and parsed content
 */
async function fetchFromInstance(nitterUrl) {
  const response = await axios.get(nitterUrl, {
    headers: BROWSER_HEADERS,
    timeout: 10000,
    maxRedirects: 5
  });

  return parseTweetContent(response.data);
}

function formatCount(value) {
  if (value === undefined || value === null || value === '') {
    return '0';
  }

  return String(value);
}

function getTweetAuthor(tweet) {
  const author = tweet.author || {};

  return {
    name: author.name || tweet.author_name || '',
    username: author.username || tweet.author_username || tweet.username || ''
  };
}

function getTweetMedia(tweet) {
  if (!Array.isArray(tweet.media)) {
    return [];
  }

  return tweet.media
    .map((item) => item?.url || item?.media_url || item?.media_url_https || item?.preview_image_url)
    .filter(Boolean);
}

function mapXquikTweet(tweet) {
  const author = getTweetAuthor(tweet);
  const username = author.username
    ? author.username.startsWith('@') ? author.username : `@${author.username}`
    : '';

  return {
    text: tweet.text || '',
    author: author.name || username,
    username,
    timestamp: tweet.created || tweet.created_at || '',
    stats: {
      replies: formatCount(tweet.reply_count),
      retweets: formatCount(tweet.retweet_count),
      likes: formatCount(tweet.like_count)
    },
    media: getTweetMedia(tweet),
    hasContent: Boolean(tweet.text),
    source: 'xquik',
    url: tweet.url || ''
  };
}

async function fetchFromXquik(originalUrl) {
  if (!XQUIK_API_KEY) {
    throw new Error('XQUIK_API_KEY is not configured');
  }

  const response = await axios.get(`${XQUIK_API_BASE_URL}/api/v1/x/tweets/search`, {
    headers: {
      Accept: 'application/json',
      'x-api-key': XQUIK_API_KEY
    },
    params: {
      q: originalUrl,
      limit: 1
    },
    timeout: 10000,
    maxRedirects: 5
  });

  const tweets = Array.isArray(response.data?.tweets) ? response.data.tweets : [];
  const tweet = tweets[0] || response.data?.tweet;

  if (!tweet) {
    throw new Error('No tweet returned from Xquik');
  }

  return mapXquikTweet(tweet);
}

/**
 * Fetch tweet content from Nitter with fallback instances
 * @param {string} originalUrl - Original X/Twitter URL
 * @returns {object} - Fetched and parsed content with instance info
 */
async function fetchTweetContent(originalUrl) {
  const errors = [];

  for (const instance of NITTER_INSTANCES) {
    try {
      const nitterUrl = transformToNitter(originalUrl, instance);
      console.log(`Trying Nitter instance: ${instance}`);
      const content = await fetchFromInstance(nitterUrl);

      if (content.hasContent) {
        console.log(`Successfully fetched from: ${instance}`);
        return { ...content, nitterInstance: instance, nitterUrl };
      } else {
        errors.push({ instance, error: 'No content found' });
      }
    } catch (error) {
      const errorMsg = error.response?.status
        ? `HTTP ${error.response.status}`
        : error.message;
      console.log(`Failed on ${instance}: ${errorMsg}`);
      errors.push({ instance, error: errorMsg });
    }
  }

  if (XQUIK_API_KEY) {
    try {
      console.log('Trying Xquik fallback');
      const content = await fetchFromXquik(originalUrl);

      if (content.hasContent) {
        console.log('Successfully fetched from Xquik');
        return { ...content, nitterInstance: null, nitterUrl: null };
      }

      errors.push({ instance: 'xquik', error: 'No content found' });
    } catch (error) {
      const errorMsg = error.response?.status
        ? `HTTP ${error.response.status}`
        : error.message;
      console.log(`Failed on Xquik: ${errorMsg}`);
      errors.push({ instance: 'xquik', error: errorMsg });
    }
  }

  // All instances failed
  const errorSummary = errors.map(e => `${e.instance}: ${e.error}`).join('; ');
  throw new Error(`All Nitter instances failed: ${errorSummary}`);
}

// Routes

/**
 * Health check endpoint
 */
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    primaryInstance: PRIMARY_NITTER_INSTANCE,
    availableInstances: NITTER_INSTANCES
  });
});

/**
 * Root endpoint with API information
 */
app.get('/', (req, res) => {
  res.json({
    name: 'X Link Fetcher',
    version: '1.0.0',
    description: 'Transform X/Twitter URLs to Nitter and fetch tweet content without API keys',
    endpoints: {
      health: '/health',
      fetch: '/fetch?url=<twitter_url>',
      transform: '/transform?url=<twitter_url>',
      mcp: '/mcp (POST) - Legacy MCP endpoint',
      sse: '/sse (GET/POST) - Streamable HTTP MCP endpoint for Poke integration'
    },
    repository: 'https://github.com/tomaitagaki/x-link-fetcher',
    documentation: 'https://github.com/tomaitagaki/x-link-fetcher#readme'
  });
});

/**
 * Transform X/Twitter URL to Nitter URL
 */
app.get('/transform', (req, res) => {
  const { url } = req.query;
  
  if (!url) {
    return res.status(400).json({
      success: false,
      error: 'URL parameter is required'
    });
  }
  
  try {
    const nitterUrl = transformToNitter(url);
    res.json({
      success: true,
      originalUrl: url,
      nitterUrl: nitterUrl
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * Fetch tweet content
 */
app.get('/fetch', async (req, res) => {
  const { url } = req.query;
  
  if (!url) {
    return res.status(400).json({
      success: false,
      error: 'URL parameter is required'
    });
  }
  
  try {
    const content = await fetchTweetContent(url);

    if (!content.hasContent) {
      return res.status(404).json({
        success: false,
        error: 'Tweet not found or could not be parsed'
      });
    }

    res.json({
      success: true,
      originalUrl: url,
      nitterUrl: content.nitterUrl,
      nitterInstance: content.nitterInstance,
      content: content
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * MCP Server endpoint for Poke integration
 */
app.post('/mcp', async (req, res) => {
  const { method, params } = req.body;
  
  if (!method) {
    return res.status(400).json({
      error: 'Method is required',
      availableMethods: ['fetch_tweet', 'transform_url']
    });
  }
  
  try {
    switch (method) {
      case 'fetch_tweet': {
        const { url } = params || {};

        if (!url) {
          return res.status(400).json({
            error: 'URL parameter is required'
          });
        }

        const content = await fetchTweetContent(url);

        res.json({
          result: {
            originalUrl: url,
            nitterUrl: content.nitterUrl,
            nitterInstance: content.nitterInstance,
            content: content
          }
        });
        break;
      }
      
      case 'transform_url': {
        const { url } = params || {};
        
        if (!url) {
          return res.status(400).json({
            error: 'URL parameter is required'
          });
        }
        
        const nitterUrl = transformToNitter(url);
        
        res.json({
          result: {
            originalUrl: url,
            nitterUrl: nitterUrl
          }
        });
        break;
      }
      
      default:
        res.status(400).json({
          error: `Unknown method: ${method}`,
          availableMethods: ['fetch_tweet', 'transform_url']
        });
    }
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

// MCP Streamable HTTP transport for Poke integration
// Store active transports by session ID
const transports = new Map();

// Helper to create an MCP server with tools
// Uses low-level setRequestHandler to properly receive tool arguments
function createMcpServer() {
  const server = new McpServer({
    name: 'x-link-fetcher',
    version: '1.0.0'
  }, {
    capabilities: {
      tools: {}
    }
  });

  // List available tools - using raw JSON Schema for inputSchema
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'fetch_tweet',
          description: 'Fetch and parse tweet content from X/Twitter URL',
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'X/Twitter URL to fetch (e.g., https://x.com/user/status/123)' }
            },
            required: ['url']
          }
        },
        {
          name: 'transform_url',
          description: 'Transform X/Twitter URL to Nitter URL',
          inputSchema: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'X/Twitter URL to transform (e.g., https://x.com/user/status/123)' }
            },
            required: ['url']
          }
        }
      ]
    };
  });

  // Handle tool calls - directly access request.params.arguments
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    console.log(`Tool called: ${name}, args:`, JSON.stringify(args));

    const url = args?.url;

    if (!url) {
      console.error('URL is undefined! Full request.params:', JSON.stringify(request.params));
      return {
        content: [{ type: 'text', text: 'Error: URL parameter is required' }],
        isError: true
      };
    }

    try {
      if (name === 'fetch_tweet') {
        console.log('Fetching tweet from URL:', url);
        const content = await fetchTweetContent(url);
        console.log(`Successfully fetched from: ${content.nitterInstance}`);
        return {
          content: [{ type: 'text', text: JSON.stringify(content, null, 2) }]
        };
      } else if (name === 'transform_url') {
        console.log('Transforming URL:', url);
        const nitterUrl = transformToNitter(url);
        console.log('Transformed to:', nitterUrl);
        return {
          content: [{ type: 'text', text: JSON.stringify({ originalUrl: url, nitterUrl }, null, 2) }]
        };
      } else {
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true
        };
      }
    } catch (error) {
      console.error(`${name} error:`, error.stack || error.message);
      return {
        content: [{ type: 'text', text: `Error: ${error.message}` }],
        isError: true
      };
    }
  });

  return server;
}

// Streamable HTTP endpoint - handles both GET and POST on /sse
// This is compatible with the MCP 2025-06-18 Streamable HTTP transport spec
app.all('/sse', async (req, res) => {
  console.log(`Received ${req.method} request to /sse`);
  if (req.method === 'POST' && req.body) {
    console.log('POST /sse body:', JSON.stringify(req.body, null, 2));
  }

  try {
    // Check for existing session ID (from header, as per Streamable HTTP spec)
    const sessionId = req.headers['mcp-session-id'];
    let transport;

    if (sessionId && transports.has(sessionId)) {
      // Reuse existing transport for this session
      transport = transports.get(sessionId);
    } else if (!sessionId && req.method === 'POST' && isInitializeRequest(req.body)) {
      // New session - create transport for initialization request
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (newSessionId) => {
          console.log(`Session initialized with ID: ${newSessionId}`);
          transports.set(newSessionId, transport);
        }
      });

      // Clean up transport when closed
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && transports.has(sid)) {
          console.log(`Transport closed for session ${sid}`);
          transports.delete(sid);
        }
      };

      // Connect the transport to a new MCP server
      const server = createMcpServer();
      await server.connect(transport);
    } else if (req.method === 'GET' && !sessionId) {
      // GET without session - client wants to establish SSE stream
      // For stateless mode or initial connection, create new transport
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (newSessionId) => {
          console.log(`Session initialized via GET with ID: ${newSessionId}`);
          transports.set(newSessionId, transport);
        }
      });

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && transports.has(sid)) {
          transports.delete(sid);
        }
      };

      const server = createMcpServer();
      await server.connect(transport);
    } else {
      // Invalid request
      res.status(400).json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Bad Request: No valid session ID provided'
        },
        id: null
      });
      return;
    }

    // Handle the request with the transport
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('Error handling /sse request:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: 'Internal server error'
        },
        id: null
      });
    }
  }
});

// Also support /mcp endpoint for clients that prefer that path
app.all('/mcp-stream', async (req, res) => {
  // Forward to /sse handler logic
  req.url = '/sse';
  app._router.handle(req, res, () => {
    res.status(404).json({ error: 'Not found' });
  });
});

// OAuth discovery endpoints for MCP clients
// For a PUBLIC server (no auth required), return 404 to indicate no OAuth config
// This tells Poke that authentication is not required

app.get('/.well-known/oauth-authorization-server', (req, res) => {
  // Return 404 to indicate no OAuth server configured (public access)
  res.status(404).json({ error: 'OAuth not configured - public access' });
});

app.get('/.well-known/oauth-protected-resource', (req, res) => {
  // Return 404 to indicate resource is not OAuth protected
  res.status(404).json({ error: 'Resource not protected - public access' });
});

app.get('/.well-known/oauth-protected-resource/:path', (req, res) => {
  // Handle path-specific OAuth discovery (e.g., /sse)
  res.status(404).json({ error: 'Resource not protected - public access' });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    success: false,
    error: 'Internal server error'
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found'
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`✨ X Link Fetcher server running on port ${PORT}`);
  console.log(`📍 Using Nitter instance: ${NITTER_INSTANCE}`);
  console.log(`🔗 Health check: http://localhost:${PORT}/health`);
  console.log(`📖 API docs: http://localhost:${PORT}/`);
});

module.exports = app;
