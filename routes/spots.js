const express = require('express');
const Joi = require('joi');
const axios = require('axios');
const { ObjectId } = require('mongodb');
const validateWith = require('../middleware/validation');
const auth = require('../middleware/auth');
const authAdmin = require('../middleware/authAdmin');
const { PUBLIC_SPOT, canReadSpot } = require('../services/publicKnowledge');

// Returns the { userId, role } from a valid x-auth-token if present, else null.
// Used by public routes that reveal extra data (e.g. a private spot) to its owner.
const optionalUser = (req) => {
  return verifyTokenWithGrace(req.header('x-auth-token'));
};
const escapeRegex = require('../utils/escapeRegex');
const multer = require('multer');
const googlePlaces = require('../services/googlePlaces');
const s3Upload = require('../services/s3Upload');
const { verifyTokenWithGrace } = require('../middleware/auth');
const {
  MAP_CLUSTER_LIMIT,
  MAP_PIN_LIMIT,
  clusterCellSize,
  longitudeCondition,
  parseMapRequest,
} = require('../utils/spotsMap');

// Configure multer for memory storage (for S3 upload)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'), false);
    }
  },
});

// Sport types for filtering
const SPORT_TYPES = [
  'skateboarding',
  'snowboarding',
  'skiing',
  'bmx',
  'mtb',
  'scooter',
  'rollerblading',
  'surfing',
  'wakeboarding',
];

// Spot venue categories
const SPOT_CATEGORIES = [
  { id: 'park', name: 'Park', icon: 'leaf' },
  { id: 'street', name: 'Street', icon: 'business' },
  // Backcountry = wild terrain away from civilization (woods/mountains), NOT a
  // resort or a developed park. Primarily a snow (ski/snowboard) + MTB concept.
  { id: 'backcountry', name: 'Backcountry', icon: 'trail-sign' },
  { id: 'indoor', name: 'Indoor', icon: 'home' },
  { id: 'diy', name: 'DIY', icon: 'construct' },
  { id: 'resort', name: 'Resort', icon: 'snow' },
  { id: 'other', name: 'Other', icon: 'ellipsis-horizontal' },
];

const SPOT_CATEGORY_IDS = SPOT_CATEGORIES.map((c) => c.id);

// Park sub-types — only meaningful when category === 'park'. Describes what
// kind of park a spot is (e.g. skatepark vs cable park vs terrain park).
const PARK_TYPES = [
  { id: 'skatepark', name: 'Skatepark', icon: 'trail-sign' },
  { id: 'terrain_park', name: 'Terrain Park', icon: 'snow' },
  { id: 'cable_park', name: 'Cable Park', icon: 'boat' },
  { id: 'bmx_park', name: 'BMX Park', icon: 'bicycle' },
  { id: 'bike_park', name: 'Bike Park', icon: 'bicycle' },
  { id: 'pump_track', name: 'Pump Track', icon: 'repeat' },
  { id: 'dirt_jumps', name: 'Dirt Jumps', icon: 'triangle' },
  { id: 'surf_park', name: 'Surf Park', icon: 'water' },
  { id: 'other', name: 'Other', icon: 'ellipsis-horizontal' },
];

const PARK_TYPE_IDS = PARK_TYPES.map((p) => p.id);

// Build Mongo condition(s) for a spot category filter. Returns an array of
// clauses to AND into a query (empty when no filter / 'all'). 'park' is
// special: it ALSO surfaces resort spots that contain a terrain park, since
// most ski/snowboard resorts have one — so a rider filtering "Park" still
// finds resort parks (product decision).
const categoryConditions = (category) => {
  if (!category || category === 'all') return [];
  if (category === 'park') {
    return [{ $or: [{ category: 'park' }, { category: 'resort', parkType: 'terrain_park' }] }];
  }
  return [{ category }];
};

const schema = {
  name: Joi.string().required(),
  latitude: Joi.number().required(),
  longitude: Joi.number().required(),
  imageURL: Joi.string().uri().allow('').allow(null).optional(),
  description: Joi.string().allow('').optional(),
  rating: Joi.number().min(0).max(5).optional(),
  tags: Joi.string().allow('').optional(),
  city: Joi.string().allow('').optional(),
  state: Joi.string().allow('').optional(),
  country: Joi.string().allow('').optional(),
  isPublic: Joi.boolean().optional(),
  sportTypes: Joi.array()
    .items(Joi.string().valid(...SPORT_TYPES))
    .optional(),
  category: Joi.string()
    .valid(...SPOT_CATEGORY_IDS)
    .optional(),
  parkType: Joi.string()
    .valid(...PARK_TYPE_IDS)
    .allow('')
    .allow(null)
    .optional(),
  website: Joi.string().uri().allow('').allow(null).optional(),
};

const updateSchema = {
  name: Joi.string().optional(),
  latitude: Joi.number().optional(),
  longitude: Joi.number().optional(),
  imageURL: Joi.string().uri().allow('').allow(null).optional(),
  description: Joi.string().allow('').optional(),
  rating: Joi.number().min(0).max(5).optional(),
  tags: Joi.string().allow('').optional(),
  city: Joi.string().allow('').optional(),
  state: Joi.string().allow('').optional(),
  country: Joi.string().allow('').optional(),
  isPublic: Joi.boolean().optional(),
  sportTypes: Joi.array()
    .items(Joi.string().valid(...SPORT_TYPES))
    .optional(),
  category: Joi.string()
    .valid(...SPOT_CATEGORY_IDS)
    .optional(),
  parkType: Joi.string()
    .valid(...PARK_TYPE_IDS)
    .allow('')
    .allow(null)
    .optional(),
  website: Joi.string().uri().allow('').allow(null).optional(),
};

const approvalSchema = {
  status: Joi.string().valid('approved', 'rejected').required(),
  rejectionReason: Joi.string().allow('').optional(),
};

module.exports = (db) => {
  const router = express.Router();
  const spotsCollection = db.collection('spots');
  const spotListsCollection = db.collection('spotlists');

  spotsCollection
    .createIndex({ approvalStatus: 1, latitude: 1, longitude: 1 }, { background: true })
    .catch(() => {});

  // Get available sport types - doesn't need DB
  router.get('/sport-types', (_req, res) => {
    res.json({
      sportTypes: SPORT_TYPES.map((sport) => ({
        value: sport,
        label: sport.charAt(0).toUpperCase() + sport.slice(1),
      })),
    });
  });

  // Get available spot categories - doesn't need DB
  router.get('/spot-categories', (_req, res) => {
    res.json({ spotCategories: SPOT_CATEGORIES });
  });

  // Get available park sub-types (used when category === 'park') - no DB
  router.get('/park-types', (_req, res) => {
    res.json({ parkTypes: PARK_TYPES });
  });

  // Search Google Places for autocomplete/location finding
  // GET /api/spots/places-search?query=skatepark&lat=40.7&lng=-74
  router.get('/places-search', auth, async (req, res) => {
    const { query, lat, lng } = req.query;

    if (!query) {
      return res.status(400).json({ error: 'Query parameter is required' });
    }

    try {
      const latitude = lat ? parseFloat(lat) : null;
      const longitude = lng ? parseFloat(lng) : null;

      // Use the Google Places text search
      let results = [];

      if (latitude && longitude) {
        // Search near the provided location
        const place = await googlePlaces.findPlaceByTextSearch(query, latitude, longitude, 50000);
        if (place) {
          // Get full details for the place
          const details = await googlePlaces.getPlaceDetails(place.place_id);
          results.push({
            placeId: place.place_id,
            name: place.name,
            address: place.formatted_address || place.vicinity,
            latitude: place.geometry?.location?.lat,
            longitude: place.geometry?.location?.lng,
            rating: details?.rating,
            types: place.types,
            photos:
              details?.photos?.slice(0, 3).map((p) => ({
                reference: p.photo_reference,
              })) || [],
          });
        }
      } else {
        // General text search without location bias
        const response = await axios.get(
          `https://maps.googleapis.com/maps/api/place/textsearch/json`,
          {
            params: {
              query: query,
              key: process.env.GOOGLE_PLACES_API_KEY,
            },
          },
        );

        if (response.data.results) {
          results = response.data.results.slice(0, 10).map((place) => ({
            placeId: place.place_id,
            name: place.name,
            address: place.formatted_address,
            latitude: place.geometry?.location?.lat,
            longitude: place.geometry?.location?.lng,
            rating: place.rating,
            types: place.types,
          }));
        }
      }

      res.json({ results });
    } catch (error) {
      console.error('Places search error:', error.message);
      res.status(500).json({ error: 'Failed to search places' });
    }
  });

  // Get place details by placeId
  // GET /api/spots/places/:placeId
  router.get('/places/:placeId', auth, async (req, res) => {
    const { placeId } = req.params;

    if (!placeId) {
      return res.status(400).json({ error: 'Place ID is required' });
    }

    try {
      const details = await googlePlaces.getPlaceDetails(placeId);

      if (!details) {
        return res.status(404).json({ error: 'Place not found' });
      }

      res.json({
        placeId: placeId,
        name: details.name,
        address: details.formatted_address,
        latitude: details.geometry?.location?.lat,
        longitude: details.geometry?.location?.lng,
        rating: details.rating,
        reviewCount: details.user_ratings_total,
        types: details.types,
        openingHours: details.opening_hours,
        photos:
          details.photos?.slice(0, 5).map((p) => ({
            reference: p.photo_reference,
            attribution: p.html_attributions?.[0],
          })) || [],
      });
    } catch (error) {
      console.error('Place details error:', error.message);
      res.status(500).json({ error: 'Failed to get place details' });
    }
  });

  // Reverse geocode coordinates to get address
  // GET /api/spots/reverse-geocode?lat=40.7&lng=-74
  router.get('/reverse-geocode', auth, async (req, res) => {
    const { lat, lng } = req.query;

    if (!lat || !lng) {
      return res.status(400).json({ error: 'lat and lng parameters are required' });
    }

    try {
      const response = await axios.get(`https://maps.googleapis.com/maps/api/geocode/json`, {
        params: {
          latlng: `${lat},${lng}`,
          key: process.env.GOOGLE_PLACES_API_KEY,
        },
      });

      if (response.data.results && response.data.results.length > 0) {
        const result = response.data.results[0];

        // Extract city and state from address components
        let city = '';
        let state = '';
        let country = '';

        for (const component of result.address_components || []) {
          if (component.types.includes('locality')) {
            city = component.long_name;
          } else if (component.types.includes('administrative_area_level_1')) {
            state = component.short_name;
          } else if (component.types.includes('country')) {
            country = component.short_name;
          }
        }

        res.json({
          address: result.formatted_address,
          city,
          state,
          country,
          placeId: result.place_id,
        });
      } else {
        res.json({ address: null, city: '', state: '', country: '' });
      }
    } catch (error) {
      console.error('Reverse geocode error:', error.message);
      res.status(500).json({ error: 'Failed to reverse geocode' });
    }
  });

  // Create a new spot
  router.post('/', [auth, validateWith(schema)], async (req, res) => {
    const {
      name,
      latitude,
      longitude,
      imageURL,
      description,
      rating,
      tags,
      city,
      state,
      isPublic,
      sportTypes,
      category,
      parkType,
      website,
    } = req.body;

    // Check if spot already exists by lat/long
    const existingSpot = await spotsCollection.findOne({
      latitude: latitude,
      longitude: longitude,
    });

    if (existingSpot) {
      return res.status(200).json(existingSpot);
    }

    // Determine approval status based on isPublic flag
    let approvalStatus = 'private';
    if (isPublic === true) {
      approvalStatus = 'pending';
    }

    const spot = {
      name,
      latitude,
      longitude,
      imageURL: imageURL || null,
      description: description || '',
      rating: rating || null,
      tags: tags || '',
      city: city || '',
      state: state || '',
      isPublic: isPublic || false,
      sportTypes: sportTypes || [],
      category: category || 'other',
      parkType: parkType || null,
      website: website || '',
      approvalStatus,
      userId: new ObjectId(req.user.userId),
      createdAt: new Date(),
    };

    // Add submittedAt if submitted for public approval
    if (isPublic === true) {
      spot.submittedAt = new Date();
    }

    try {
      const result = await spotsCollection.insertOne(spot);
      spot._id = result.insertedId;
      res.status(201).json(spot);
    } catch (error) {
      console.error('Error creating spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Bulk insert spots
  router.post('/bulk', [auth], async (req, res) => {
    const { parks } = req.body;
    if (!Array.isArray(parks) || parks.length === 0) {
      return res.status(400).json({ error: 'parks must be a non-empty array' });
    }
    // Validate each spot (reuse schema)
    const invalid = parks.find((spot) => {
      const { error } = Joi.validate(spot, schema);
      return error;
    });
    if (invalid) {
      return res.status(400).json({ error: 'One or more spots are invalid' });
    }
    try {
      const processedSpots = [];

      for (const park of parks) {
        // Check if spot already exists by lat/long
        const existingSpot = await spotsCollection.findOne({
          latitude: park.latitude,
          longitude: park.longitude,
        });

        if (existingSpot) {
          processedSpots.push(existingSpot);
        } else {
          // Insert new spot
          const result = await spotsCollection.insertOne(park);
          const newSpot = { ...park, _id: result.insertedId };
          processedSpots.push(newSpot);
        }
      }

      res.status(201).json(processedSpots);
    } catch (error) {
      console.error('Error bulk inserting spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Lightweight endpoint for map pins — coordinates only, trimmed projection.
  // Supports bounding-box query (minLat, maxLat, minLng, maxLng) plus sportType/category filters.
  router.get('/map-pins', async (req, res) => {
    const startedAt = Date.now();
    try {
      const { sportType, category, country } = req.query;
      const mapRequest = parseMapRequest(req.query);

      const query = { ...PUBLIC_SPOT };
      const andConditions = [];

      if (mapRequest.bounds) {
        query.latitude = {
          $gte: mapRequest.bounds.minLat,
          $lte: mapRequest.bounds.maxLat,
        };
        const lngCondition = longitudeCondition(mapRequest.bounds.minLng, mapRequest.bounds.maxLng);
        if (lngCondition.longitude) query.longitude = lngCondition.longitude;
        else andConditions.push(lngCondition);
      } else {
        query.latitude = { $exists: true };
        query.longitude = { $exists: true };
      }

      if (sportType && sportType !== 'all') {
        query.sportTypes = sportType;
      }

      if (country && country !== 'all') query.country = country;

      if (mapRequest.version === 2) {
        query.latitude = { ...query.latitude, $type: 'number' };
        query.longitude = { ...query.longitude, $type: 'number' };
      }

      andConditions.push(...categoryConditions(category));

      if (andConditions.length) {
        query.$and = andConditions;
      }

      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');

      if (mapRequest.aggregate && mapRequest.version === 2) {
        const cellSize = clusterCellSize(mapRequest.zoom);
        const clusters = await spotsCollection
          .aggregate(
            [
              { $match: query },
              {
                $group: {
                  _id: {
                    lat: { $floor: { $divide: [{ $add: ['$latitude', 90] }, cellSize] } },
                    lng: { $floor: { $divide: [{ $add: ['$longitude', 180] }, cellSize] } },
                  },
                  latitude: { $avg: '$latitude' },
                  longitude: { $avg: '$longitude' },
                  count: { $sum: 1 },
                },
              },
              { $sort: { count: -1 } },
              { $limit: MAP_CLUSTER_LIMIT },
              {
                $project: {
                  _id: 0,
                  id: {
                    $concat: [
                      'cluster-',
                      { $toString: '$_id.lat' },
                      '-',
                      { $toString: '$_id.lng' },
                    ],
                  },
                  latitude: 1,
                  longitude: 1,
                  count: 1,
                },
              },
            ],
            { maxTimeMS: 3000 },
          )
          .toArray();
        console.info('[SpotsMap]', {
          type: 'clusters',
          count: clusters.length,
          zoom: mapRequest.zoom,
          durationMs: Date.now() - startedAt,
        });
        return res.json({
          type: 'clusters',
          dataVersion: new Date().toISOString(),
          items: clusters,
        });
      }

      const pins = await spotsCollection
        .find(query, {
          projection: {
            name: 1,
            latitude: 1,
            longitude: 1,
            category: 1,
            sportTypes: 1,
            city: 1,
            state: 1,
            country: 1,
            ...(mapRequest.version === 1 ? { rating: 1, imageURL: 1, description: 1 } : {}),
          },
          maxTimeMS: 3000,
        })
        .limit(mapRequest.version === 2 ? MAP_PIN_LIMIT : 0)
        .toArray();

      console.info('[SpotsMap]', {
        type: 'pins',
        count: pins.length,
        zoom: mapRequest.zoom,
        durationMs: Date.now() - startedAt,
      });
      if (mapRequest.version === 1) return res.json(pins);
      return res.json({ type: 'pins', dataVersion: new Date().toISOString(), items: pins });
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ error: error.message });
      console.error('Error retrieving map pins', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Compact country/state counts for the root list view. This intentionally
  // avoids sending thousands of full spot records just to render browse cards.
  router.get('/browse-summary', async (req, res) => {
    try {
      const { sportType, category, country } = req.query;
      const query = { ...PUBLIC_SPOT };
      if (sportType && sportType !== 'all') query.sportTypes = sportType;
      if (country && country !== 'all') query.country = country;
      const conditions = categoryConditions(category);
      if (conditions.length) query.$and = conditions;

      const groups = await spotsCollection
        .aggregate(
          [
            { $match: query },
            {
              $group: {
                _id: { state: { $ifNull: ['$state', 'Unknown'] } },
                count: { $sum: 1 },
              },
            },
            { $project: { _id: 0, state: '$_id.state', count: 1 } },
            { $sort: { count: -1 } },
          ],
          { maxTimeMS: 3000 },
        )
        .toArray();
      res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      res.json({ groups });
    } catch (error) {
      console.error('Error retrieving spots browse summary', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Get all approved public spots with pagination and filtering
  router.get('/', async (req, res) => {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 50;
      const skip = (page - 1) * limit;
      const sort = req.query.sort || 'name';
      const order = req.query.order === 'desc' ? -1 : 1;
      const { sportType, category, q, country } = req.query;

      // Only return approved public spots for public API
      const query = { ...PUBLIC_SPOT };

      // Filter by country
      if (country && country !== 'all') {
        query.country = country;
      }

      // Filter by sport type
      if (sportType && sportType !== 'all') {
        query.sportTypes = sportType;
      }

      // Filter by category (park, street, backcountry, indoor, diy, resort,
      // other). 'park' also pulls in resort spots with a terrain park.
      const catConditions = categoryConditions(category);
      if (catConditions.length) {
        query.$and = [...(query.$and || []), ...catConditions];
      }

      // Search by name
      if (q) {
        query.name = { $regex: escapeRegex(q), $options: 'i' };
      }

      const totalCount = await spotsCollection.countDocuments(query);
      const spots = await spotsCollection
        .find(query)
        .sort({ [sort]: order })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.status(200).json({
        spots,
        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
          hasMore: page * limit < totalCount,
        },
      });
    } catch (error) {
      console.error('Error retrieving spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Get all spots (including unapproved) - Admin only
  router.get('/all', [authAdmin()], async (req, res) => {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 50;
      const skip = (page - 1) * limit;
      const sort = req.query.sort || 'name';
      const order = req.query.order === 'desc' ? -1 : 1;

      const totalCount = await spotsCollection.countDocuments();
      const spots = await spotsCollection
        .find()
        .sort({ [sort]: order })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.status(200).json({
        spots,
        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
          hasMore: page * limit < totalCount,
        },
      });
    } catch (error) {
      console.error('Error retrieving all spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Get pending spots for admin review
  router.get('/pending', [authAdmin()], async (req, res) => {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 50;
      const skip = (page - 1) * limit;

      const query = { approvalStatus: 'pending' };

      const totalCount = await spotsCollection.countDocuments(query);
      const spots = await spotsCollection
        .find(query)
        .sort({ submittedAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.status(200).json({
        spots,
        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
          hasMore: page * limit < totalCount,
        },
      });
    } catch (error) {
      console.error('Error retrieving pending spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Search spots with filters (only approved spots)
  router.get('/search', async (req, res) => {
    try {
      const { q, city, state, tags, category } = req.query;
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 50;
      const skip = (page - 1) * limit;

      // Only search approved spots for public API
      const query = { ...PUBLIC_SPOT };

      // Text search on name
      if (q) {
        query.name = { $regex: escapeRegex(q), $options: 'i' };
      }

      // Filter by city
      if (city) {
        query.city = { $regex: escapeRegex(city), $options: 'i' };
      }

      // Filter by state
      if (state) {
        query.state = { $regex: `^${escapeRegex(state)}$`, $options: 'i' };
      }

      // Filter by sport category (stored in sportTypes array)
      if (category && category !== 'all') {
        query.sportTypes = category;
      }

      // Filter by tags (comma-separated)
      if (tags) {
        const tagList = tags.split(',').map((t) => t.trim());
        query.tags = {
          $regex: tagList.map((t) => `(?=.*${escapeRegex(t)})`).join(''),
          $options: 'i',
        };
      }

      const totalCount = await spotsCollection.countDocuments(query);
      const spots = await spotsCollection
        .find(query)
        .sort({ name: 1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.status(200).json({
        spots,
        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
          hasMore: page * limit < totalCount,
        },
      });
    } catch (error) {
      console.error('Error searching spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Get user's own spots (all statuses)
  router.get('/my-spots', [auth], async (req, res) => {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 50;
      const skip = (page - 1) * limit;

      const query = { userId: new ObjectId(req.user.userId) };

      const totalCount = await spotsCollection.countDocuments(query);
      const spots = await spotsCollection
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.status(200).json({
        spots,
        pagination: {
          page,
          limit,
          totalCount,
          totalPages: Math.ceil(totalCount / limit),
          hasMore: page * limit < totalCount,
        },
      });
    } catch (error) {
      console.error('Error retrieving user spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // One default "Saved Spots" list per user backs the one-tap save / My Spots
  // "saved" bucket. Partial-unique so concurrent saves can't create duplicates.
  spotListsCollection
    .createIndex({ userId: 1 }, { unique: true, partialFilterExpression: { isDefaultSaved: true } })
    .catch(() => {});

  const SAVED_LIST_NAME = 'Saved Spots';

  // Get the current user's saved spots (the default Saved Spots list), paginated
  // newest-first. Backs the "Saved" half of the flat My Spots view.
  router.get('/saved', [auth], async (req, res) => {
    try {
      const page = Math.max(0, Number.parseInt(req.query.page, 10) || 0);
      const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
      const list = await spotListsCollection.findOne({
        userId: req.user.userId,
        isDefaultSaved: true,
      });
      const ids = (list?.spotIds || []).slice().reverse(); // newest saved first
      const total = ids.length;
      const pageIds = ids.slice(page * limit, page * limit + limit);
      const found = (await spotsCollection.find({ _id: { $in: pageIds } }).toArray()).filter(
        (spot) => canReadSpot(spot, req.user),
      );
      // Preserve saved order
      const byId = new Map(found.map((s) => [String(s._id), s]));
      const spots = pageIds.map((sid) => byId.get(String(sid))).filter(Boolean);
      res.status(200).json({
        spots,
        pagination: {
          page,
          limit,
          totalCount: total,
          totalPages: Math.ceil(total / limit),
          hasMore: (page + 1) * limit < total,
        },
      });
    } catch (error) {
      console.error('Error retrieving saved spots', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Get a single spot by ID
  router.get('/:id', async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!canReadSpot(spot, optionalUser(req))) {
        return res.status(404).json({ error: 'Spot not found' });
      }
      // Hide community-reported photos from the public response.
      if (Array.isArray(spot.userPhotos)) {
        spot.userPhotos = spot.userPhotos.filter((p) => !p.hidden);
      }
      res.status(200).json(spot);
    } catch (error) {
      console.error('Error retrieving spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Update a spot (owner or admin only)
  router.put('/:id', [auth, validateWith(updateSchema)], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    const existing = await spotsCollection.findOne({ _id: new ObjectId(id) });
    if (!existing) {
      return res.status(404).json({ error: 'Spot not found' });
    }
    const isOwner = existing.userId && String(existing.userId) === String(req.user.userId);
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Not authorized to edit this spot' });
    }

    const {
      name,
      latitude,
      longitude,
      imageURL,
      description,
      rating,
      tags,
      city,
      state,
      sportTypes,
      category,
      parkType,
      website,
    } = req.body;

    // Build update object with only provided fields
    const updateFields = {};
    if (req.body.isPublic === false) {
      updateFields.isPublic = false;
      updateFields.approvalStatus = 'private';
    } else if (req.body.isPublic === true && existing.isPublic !== true && isOwner) {
      updateFields.isPublic = true;
      updateFields.approvalStatus = 'pending';
      updateFields.submittedAt = new Date();
    }
    if (name !== undefined) updateFields.name = name;
    if (latitude !== undefined) updateFields.latitude = latitude;
    if (longitude !== undefined) updateFields.longitude = longitude;
    if (imageURL !== undefined) updateFields.imageURL = imageURL;
    if (description !== undefined) updateFields.description = description;
    if (rating !== undefined) updateFields.rating = rating;
    if (tags !== undefined) updateFields.tags = tags;
    if (city !== undefined) updateFields.city = city;
    if (state !== undefined) updateFields.state = state;
    if (sportTypes !== undefined) updateFields.sportTypes = sportTypes;
    if (category !== undefined) updateFields.category = category;
    if (parkType !== undefined) updateFields.parkType = parkType;
    if (website !== undefined) updateFields.website = website;
    updateFields.updatedAt = new Date();

    try {
      const result = await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updateFields },
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      const updatedSpot = await spotsCollection.findOne({
        _id: new ObjectId(id),
      });
      res.status(200).json(updatedSpot);
    } catch (error) {
      console.error('Error updating spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Approve a spot (admin only)
  router.put('/:id/approve', [authAdmin(), validateWith(approvalSchema)], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    try {
      const updateFields = {
        approvalStatus: 'approved',
        reviewedAt: new Date(),
        reviewedBy: new ObjectId(req.user.userId),
        updatedAt: new Date(),
      };

      const result = await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updateFields },
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      const updatedSpot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      res.status(200).json(updatedSpot);
    } catch (error) {
      console.error('Error approving spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Reject a spot (admin only)
  router.put('/:id/reject', [authAdmin(), validateWith(approvalSchema)], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    const { rejectionReason } = req.body;

    try {
      const updateFields = {
        approvalStatus: 'rejected',
        rejectionReason: rejectionReason || '',
        reviewedAt: new Date(),
        reviewedBy: new ObjectId(req.user.userId),
        updatedAt: new Date(),
      };

      const result = await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updateFields },
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      const updatedSpot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      res.status(200).json(updatedSpot);
    } catch (error) {
      console.error('Error rejecting spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Delete a spot (owner or admin only)
  router.delete('/:id', [auth], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!spot) {
        return res.status(404).json({ error: 'Spot not found' });
      }
      const isOwner = spot.userId && String(spot.userId) === String(req.user.userId);
      if (!isOwner && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Not authorized to delete this spot' });
      }

      // Clean up the owner's uploaded photos from S3 (best-effort)
      for (const photo of spot.userPhotos || []) {
        if (photo.key) {
          try {
            await s3Upload.deleteFile(photo.key);
          } catch (err) {
            console.error(`[Spots] Failed to delete S3 photo ${photo.key}:`, err.message);
          }
        }
      }

      // Remove the spot from all spot lists
      await spotListsCollection.updateMany(
        { spotIds: new ObjectId(id) },
        { $pull: { spotIds: new ObjectId(id) } },
      );

      // Then delete the spot
      const result = await spotsCollection.deleteOne({ _id: new ObjectId(id) });
      if (result.deletedCount === 0) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      res.status(200).json({ message: 'Spot deleted successfully' });
    } catch (error) {
      console.error('Error deleting spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Get lists containing a specific spot
  router.get('/:id/lists', [auth], async (req, res) => {
    const spotId = req.params.id;
    if (!ObjectId.isValid(spotId)) {
      return res.status(400).json({ error: 'Invalid spot ID' });
    }
    try {
      const spotLists = await spotListsCollection
        .find({
          spotIds: new ObjectId(spotId),
          userId: req.user.userId,
        })
        .toArray();
      res.status(200).json(spotLists);
    } catch (error) {
      console.error('Error retrieving spot lists', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // One-tap save: add a spot to the user's default "Saved Spots" bucket.
  // Frictionless (no free-tier limit) so saving from the map is always easy.
  router.post('/:id/save', [auth], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid spot ID' });
    }
    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!canReadSpot(spot, req.user)) {
        return res.status(404).json({ error: 'Spot not found' });
      }
      // Ensure the default saved list exists (atomic upsert; spotIds untouched here).
      await spotListsCollection.updateOne(
        { userId: req.user.userId, isDefaultSaved: true },
        {
          $setOnInsert: {
            userId: req.user.userId,
            isDefaultSaved: true,
            name: SAVED_LIST_NAME,
            description: '',
            spotIds: [],
            createdAt: new Date(),
          },
        },
        { upsert: true },
      );
      await spotListsCollection.updateOne(
        { userId: req.user.userId, isDefaultSaved: true },
        { $addToSet: { spotIds: new ObjectId(id) }, $set: { updatedAt: new Date() } },
      );
      res.status(200).json({ saved: true });
    } catch (error) {
      console.error('Error saving spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  // Remove a spot from the user's default "Saved Spots" bucket.
  router.delete('/:id/save', [auth], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid spot ID' });
    }
    try {
      await spotListsCollection.updateOne(
        { userId: req.user.userId, isDefaultSaved: true },
        { $pull: { spotIds: new ObjectId(id) }, $set: { updatedAt: new Date() } },
      );
      res.status(200).json({ saved: false });
    } catch (error) {
      console.error('Error unsaving spot', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  /**
   * GET /api/spots/:id/places-info
   * Fetch and cache Google Places data for a spot
   */
  router.get('/:id/places-info', async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!canReadSpot(spot, optionalUser(req))) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      // Check if we already have cached Google Places data (cache for 30 days)
      const cacheAge = spot.googlePlacesCachedAt
        ? Date.now() - new Date(spot.googlePlacesCachedAt).getTime()
        : Infinity;
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;

      if (spot.googlePlaceId && spot.googlePhotos && cacheAge < thirtyDays) {
        return res.json({
          cached: true,
          placeId: spot.googlePlaceId,
          googlePhotos: spot.googlePhotos,
          placeData: spot.googlePlaceData,
        });
      }

      // Fetch from Google Places API
      const placeData = await googlePlaces.fetchAndCachePlaceData(
        spot.name,
        spot.latitude,
        spot.longitude,
        id.toString(),
        5, // max 5 photos
      );

      if (!placeData.found) {
        return res.json({ found: false, message: 'No matching place found on Google' });
      }

      // Update spot with cached data
      await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            googlePlaceId: placeData.placeId,
            googlePhotos: placeData.googlePhotos,
            googlePlaceData: placeData.placeData,
            googlePlacesCachedAt: new Date(),
          },
        },
      );

      res.json({
        cached: false,
        placeId: placeData.placeId,
        googlePhotos: placeData.googlePhotos,
        placeData: placeData.placeData,
      });
    } catch (error) {
      console.error('Error fetching places info:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  /**
   * GET /api/spots/:id/photos
   * Get all photos for a spot (Google + user uploaded)
   */
  router.get('/:id/photos', async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!canReadSpot(spot, optionalUser(req))) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      const photos = {
        googlePhotos: spot.googlePhotos || [],
        userPhotos: (spot.userPhotos || []).filter((p) => !p.hidden),
        mainImage: spot.imageURL,
      };

      res.json(photos);
    } catch (error) {
      console.error('Error fetching photos:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  /**
   * POST /api/spots/:id/photos
   * Upload a user photo for a spot
   */
  router.post('/:id/photos', [auth, upload.single('photo')], async (req, res) => {
    const id = req.params.id;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No photo provided' });
    }

    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!spot) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      // Upload to S3
      const fileName = `${id}-user-${Date.now()}.${req.file.mimetype.split('/')[1]}`;
      const result = await s3Upload.uploadFile(
        req.file.buffer,
        fileName,
        req.file.mimetype,
        'spots',
      );

      const newPhoto = {
        url: result.fileUrl,
        key: result.fileKey,
        userId: req.user.userId,
        uploadedAt: new Date(),
      };

      // Add to userPhotos array
      await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $push: { userPhotos: newPhoto } },
      );

      console.log(`[Spots] User ${req.user.userId} uploaded photo for spot ${id}`);

      res.status(201).json(newPhoto);
    } catch (error) {
      console.error('Error uploading photo:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  /**
   * DELETE /api/spots/:id/photos/:photoKey
   * Delete a user-uploaded photo (only owner or admin)
   */
  router.delete('/:id/photos/:photoKey', [auth], async (req, res) => {
    const { id, photoKey } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!spot) {
        return res.status(404).json({ error: 'Spot not found' });
      }

      // Find the photo
      const photo = (spot.userPhotos || []).find((p) => p.key === photoKey);
      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Check authorization (owner or admin)
      if (photo.userId !== req.user.userId && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Not authorized to delete this photo' });
      }

      // Delete from S3
      await s3Upload.deleteFile(photoKey);

      // Remove from userPhotos array
      await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $pull: { userPhotos: { key: photoKey } } },
      );

      console.log(`[Spots] Photo ${photoKey} deleted from spot ${id}`);

      res.json({ message: 'Photo deleted successfully' });
    } catch (error) {
      console.error('Error deleting photo:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  /**
   * POST /api/spots/:id/photos/:photoKey/report
   * Community moderation for user-contributed photos (Google-Maps-style: photos
   * are public immediately, but any user can report one). A photo is auto-hidden
   * once enough DISTINCT users report it; an admin can still hard-delete it.
   */
  const PHOTO_REPORT_HIDE_THRESHOLD = 3;
  router.post('/:id/photos/:photoKey/report', [auth], async (req, res) => {
    const { id, photoKey } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    try {
      const spot = await spotsCollection.findOne({ _id: new ObjectId(id) });
      if (!spot) {
        return res.status(404).json({ error: 'Spot not found' });
      }
      const photo = (spot.userPhotos || []).find((p) => p.key === photoKey);
      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Record this reporter once (idempotent per user).
      await spotsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $addToSet: { 'userPhotos.$[p].reportedBy': req.user.userId } },
        { arrayFilters: [{ 'p.key': photoKey }] },
      );

      // Auto-hide once distinct reports reach the threshold.
      const updated = await spotsCollection.findOne(
        { _id: new ObjectId(id) },
        { projection: { userPhotos: 1 } },
      );
      const updatedPhoto = (updated.userPhotos || []).find((p) => p.key === photoKey);
      const reportCount = (updatedPhoto?.reportedBy || []).length;
      if (reportCount >= PHOTO_REPORT_HIDE_THRESHOLD && !updatedPhoto.hidden) {
        await spotsCollection.updateOne(
          { _id: new ObjectId(id) },
          { $set: { 'userPhotos.$[p].hidden': true } },
          { arrayFilters: [{ 'p.key': photoKey }] },
        );
        console.log(
          `[Spots] Photo ${photoKey} on spot ${id} auto-hidden after ${reportCount} reports`,
        );
      }

      res.json({ reported: true });
    } catch (error) {
      console.error('Error reporting photo:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  return router;
};
