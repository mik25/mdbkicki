const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');
const winston = require('winston');
const schedule = require('node-schedule');

// Winston logger configuration
const logger = winston.createLogger({
    level: 'debug',
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ level, message, timestamp }) => {
            return `${timestamp} ${level}: ${message}`;
        })
    ),
    transports: [
        new winston.transports.Console(),
        new winston.transports.File({ filename: 'addon.log' })
    ]
});

const TMDB_API_KEY = 'f051e7366c6105ad4f9aafe4733d9dae';
const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const KNABEN_ADDON_URL = 'https://torrentio-plus.miykmc.workers.dev';
const CACHE_DIR = path.join(__dirname, 'cache');
const CATALOG_CACHE_FILE = path.join(CACHE_DIR, 'catalog_cache.json');
const META_CACHE_FILE = path.join(CACHE_DIR, 'meta_cache.json');

let catalogCache = {};
let metaCache = {};

// Stream cache
let streamCache = {};
const STREAM_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

const manifest = {
    id: 'org.stremio.uk-comedy-movies',
    version: '1.0.0',
    name: 'UK Comedy Movies',
    description: 'UK comedy movies - works with ALL your stream addons',
    catalogs: [
        {
            type: 'Easynews',
            id: 'uk-comedy-movies',
            name: 'UK Comedy Movies',
            extra: [
                { name: 'search', isRequired: false }
            ]
        }
    ],
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie'],
    idPrefixes: ['tt', 'tmdb']
};

const builder = new addonBuilder(manifest);

async function ensureCacheDirectory() {
    try {
        await fs.mkdir(CACHE_DIR, { recursive: true });
        logger.debug('Cache directory ensured');
    } catch (error) {
        logger.error('Error creating cache directory:', error);
    }
}

async function loadCache() {
    try {
        const catalogData = await fs.readFile(CATALOG_CACHE_FILE, 'utf8');
        catalogCache = JSON.parse(catalogData);
        logger.debug(`Catalog cache loaded. Items: ${catalogCache.data ? catalogCache.data.length : 0}`);
    } catch (error) {
        logger.info('No existing catalog cache found. Will create a new one.');
    }

    try {
        const metaData = await fs.readFile(META_CACHE_FILE, 'utf8');
        metaCache = JSON.parse(metaData);
        logger.debug(`Meta cache loaded. Items: ${Object.keys(metaCache).length}`);
    } catch (error) {
        logger.info('No existing meta cache found. Will create a new one.');
    }
}

async function saveCache() {
    try {
        await fs.writeFile(CATALOG_CACHE_FILE, JSON.stringify(catalogCache));
        await fs.writeFile(META_CACHE_FILE, JSON.stringify(metaCache));
        logger.debug('Cache saved successfully');
    } catch (error) {
        logger.error('Error saving cache:', error);
    }
}

async function fetchUKComedyMovies() {
    let page = 1;
    let totalPages = 1;
    const allResults = [];

    try {
        do {
            const url = `${TMDB_BASE_URL}/discover/movie?api_key=${TMDB_API_KEY}&with_genres=35&with_original_language=en&with_origin_country=GB&primary_release_date.gte=2020-01-01&primary_release_date.lte=2025-12-31&page=${page}`;
            logger.debug(`Requesting TMDB: ${url}`);

            const response = await axios.get(url);
            const { results, total_pages } = response.data;
            totalPages = total_pages;

            logger.debug(`Page ${page}/${totalPages} fetched. Results: ${results.length}`);

            // Filter movies with a rating above 4
            const filteredResults = results.filter(movie => movie.vote_average > 5);
            allResults.push(...filteredResults);

            page++;
        } while (page <= totalPages);

        allResults.sort((a, b) => new Date(b.release_date) - new Date(a.release_date));
        logger.info(`Total UK Comedy movies fetched after filtering: ${allResults.length}`);
        return allResults;
    } catch (error) {
        logger.error('Error fetching UK Comedy movies:', error);
        return [];
    }
}

async function fetchMovieMetadata(movieId) {
    try {
        const url = `${TMDB_BASE_URL}/movie/${movieId}?api_key=${TMDB_API_KEY}&append_to_response=external_ids`;
        const response = await axios.get(url);
        return response.data;
    } catch (error) {
        logger.error(`Error fetching metadata for movie ID ${movieId}:`, error.message);
        return { error: 'Failed to fetch movie data' };
    }
}

async function updateCatalogAndMetaCache() {
    logger.info('Updating catalog and meta cache...');
    try {
        const results = await fetchUKComedyMovies();
        catalogCache = {
            timestamp: Date.now(),
            data: results
        };

        // Fetch meta information for all movies
        for (const movie of results) {
            const movieId = movie.id;
            logger.debug(`Fetching meta for movie ID: ${movieId}`);
            const movieData = await fetchMovieMetadata(movieId);
            metaCache[movieId] = {
                timestamp: Date.now(),
                data: movieData
            };
        }

        await saveCache();
        logger.info(`Catalog and meta cache updated. Items: ${results.length}`);
    } catch (error) {
        logger.error('Error updating catalog and meta cache:', error);
    }
}

builder.defineCatalogHandler(async (args) => {
    const searchQuery = args.extra && args.extra.search ? args.extra.search : '';
    logger.debug(`Catalog request received. Query: "${searchQuery}"`);

    let results = catalogCache.data || [];
    logger.debug(`Catalog cache has ${results.length} items`);

    if (searchQuery) {
        results = results.filter(movie => 
            movie.title.toLowerCase().includes(searchQuery.toLowerCase())
        );
        logger.debug(`Filtered results for "${searchQuery}": ${results.length}`);
    }

    const metas = results.map(item => {
        const metaData = metaCache[item.id]?.data;
        const imdbId = metaData?.imdb_id;
        const finalId = imdbId || `tmdb-${item.id}`;

        return {
            id: finalId,
            type: 'movie',
            name: item.title,
            poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
            description: item.overview || 'No description available',
            releaseInfo: item.release_date ? item.release_date.split('-')[0] : 'Unknown'
        };
    });

    logger.info(`Catalog request processed. Query: "${searchQuery}", Results: ${metas.length}`);
    return { metas };
});

builder.defineMetaHandler(async (args) => {
    const id = args.id.split('-')[1];
    logger.debug(`Meta request received for movie ID: ${id}`);

    if (!metaCache[id]) {
        logger.warn(`Meta not found for movie ID: ${id}`);
        return { meta: null };
    }

    const movieData = metaCache[id].data;

    if (movieData.error) {
        logger.warn(`Meta request failed for movie ID: ${id}`);
        return { meta: null };
    }

    const { 
        title, 
        overview, 
        poster_path, 
        release_date, 
        genres, 
        runtime, 
        vote_average, 
        backdrop_path 
    } = movieData;

    logger.info(`Meta request processed for movie ID: ${id}`);
    return {
        meta: {
            id: args.id,
            type: 'movie',
            name: title || 'Unknown Title',
            poster: poster_path ? `https://image.tmdb.org/t/p/w500${poster_path}` : null,
            background: backdrop_path ? `https://image.tmdb.org/t/p/w1280${backdrop_path}` : null,
            description: overview || 'No description available',
            releaseInfo: release_date ? release_date.split('-')[0] : 'Unknown',
            genre: genres && Array.isArray(genres) ? genres.map(g => g.name) : [],
            runtime: runtime ? `${runtime} min` : 'Unknown',
            rating: vote_average ? vote_average.toFixed(1) : 'N/A',
        }
    };
});

builder.defineStreamHandler(async ({ type, id }) => {
    try {
        logger.debug(`Stream request - Type: ${type}, ID: ${id}`);
        
        if (id.startsWith('tt')) {
            logger.debug(`IMDB ID detected, no custom streams needed: ${id}`);
            return { streams: [] };
        }
        
        if (id.startsWith('tmdb-')) {
            const tmdbId = id.replace('tmdb-', '');
            const cacheKey = `${type}:${tmdbId}`;
            
            const cached = streamCache[cacheKey];
            if (cached && Date.now() - cached.timestamp < STREAM_CACHE_TTL) {
                logger.info(`Returning cached streams for TMDB ${tmdbId}`);
                return { streams: cached.streams };
            }
            
            logger.info(`TMDB-only content detected: ${tmdbId}, fetching streams from Knaben addon`);
            
            const metaData = metaCache[tmdbId]?.data;
            if (!metaData) {
                logger.warn(`No metadata found for TMDB ${tmdbId}`);
                return { streams: [] };
            }
            
            const title = metaData.title || metaData.name;
            logger.info(`Found metadata: ${title}`);
            
            if (metaData.imdb_id) {
                logger.info(`TMDB has IMDB ID: ${metaData.imdb_id}, querying Knaben addon`);
                
                try {
                    const knabenUrl = `${KNABEN_ADDON_URL}/stream/${type}/${metaData.imdb_id}.json`;
                    logger.debug(`Querying Knaben addon: ${knabenUrl}`);
                    
                    const knabenResponse = await axios.get(knabenUrl, { timeout: 15000 });
                    
                    if (knabenResponse.data && knabenResponse.data.streams) {
                        const streams = knabenResponse.data.streams.map(stream => ({
                            ...stream,
                            title: `${stream.title}\n🎭 UK Comedy via Knaben`
                        }));
                        
                        streamCache[cacheKey] = {
                            timestamp: Date.now(),
                            streams: streams
                        };
                        
                        logger.info(`Found ${streams.length} streams from Knaben addon`);
                        return { streams };
                    }
                } catch (error) {
                    logger.error(`Error querying Knaben addon: ${error.message}`);
                }
            } else {
                logger.info(`No IMDB ID available for TMDB ${tmdbId}, cannot query Knaben`);
            }
            
            return { streams: [] };
        }
        
        return { streams: [] };
    } catch (error) {
        logger.error('Stream handler error:', error);
        return { streams: [] };
    }
});

async function startServer() {
    await ensureCacheDirectory();
    await loadCache();

    async function refreshCache() {
        logger.info('Scheduled update: Refreshing catalog and meta cache');
        await updateCatalogAndMetaCache();
    }

    // Schedule cache refresh every day at midnight
    schedule.scheduleJob('0 0 * * *', refreshCache);

    // Initial cache refresh if needed
    if (!catalogCache.timestamp || Date.now() - catalogCache.timestamp > 24 * 60 * 60 * 1000) {
        logger.info('Initial cache refresh needed');
        await refreshCache();
    } else {
        logger.info('Cache is up to date. Next refresh scheduled for midnight');
    }

    const interface = builder.getInterface();
    const port = process.env.PORT || 7860;

    logger.info(`Starting Stremio Add-on server on port ${port}`);
    logger.info(`Knaben addon URL: ${KNABEN_ADDON_URL}`);
    serveHTTP(interface, { port });
}

startServer();
